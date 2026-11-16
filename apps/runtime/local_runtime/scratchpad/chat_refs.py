"""A Chat's claimed references: binding them for a run, and forking them."""

from __future__ import annotations

from collections.abc import Sequence
from functools import partial

import anyio
import anyio.to_thread

from local_runtime.scratchpad.content_files import (
    agent_filename,
    install_immutable,
    require_regular_file,
    resolve_chat_items,
)
from local_runtime.scratchpad.contracts import ScratchpadError
from local_runtime.scratchpad.file_layout import (
    chat_scratchpad_dir,
    chat_scratchpad_inputs_dir,
    chat_scratchpad_object_path,
    chat_scratchpad_work_dir,
)
from local_runtime.scratchpad.manifest import ScratchpadManifestError
from local_runtime.scratchpad.schema import (
    ChatScratchpadManifest,
    LocalContentTarget,
    ScratchChatItem,
    ScratchpadRunScope,
    ScratchRefInput,
    ScratchResolvedRef,
    utc_now,
)
from local_runtime.scratchpad.service_base import ScratchpadServiceBase
from local_runtime.scratchpad.validation import (
    manifest_error,
    normalize_ref_inputs,
    ref_payload,
    require_owner,
    same_ref,
    validate_runtime_id,
)


class ScratchpadChatRefs(ScratchpadServiceBase):
    """Binds and forks a Chat's claimed references."""

    async def bind_chat(
        self,
        workspace_id: str,
        chat_id: str,
        refs: Sequence[ScratchRefInput] | None = None,
    ) -> ScratchpadRunScope:
        """Build an agent run scope from manifest-authorized Chat references.

        Callers should pass only references reachable from the model-visible
        active branch. ``None`` is intended for administrative inspection and
        includes all Chat references.
        """

        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        chat_id = validate_runtime_id(chat_id, "chat")
        await self._require_chat_owner(workspace_id, chat_id, owner_id)
        requested = normalize_ref_inputs(refs) if refs is not None else None
        try:
            async with self._workspace_lock(workspace_id):
                self._ensure_chat_dirs(workspace_id, chat_id)
                manifest = self.manifests.load_chat(workspace_id, chat_id)
                if manifest is None:
                    manifest = ChatScratchpadManifest(
                        workspace_id=workspace_id,
                        chat_id=chat_id,
                        owner_id=owner_id,
                    )
                    self.manifests.save_chat(manifest)
                else:
                    require_owner(manifest.owner_id, owner_id, resource="Chat")
                selected = self._select_chat_refs(manifest, requested)
                selected_identities = [item.identity() for item in selected]

            if self.external_reference_authorizer is not None:
                external_items = tuple(item for item in selected if item.scratch_type.is_external)
                if external_items:
                    # Re-check Chat policy and live provider/auth state for
                    # every run, including replay/fork history where no new
                    # draft claim occurs. Keep network work outside the
                    # process-shared filesystem lock.
                    await self.external_reference_authorizer(
                        workspace_id,
                        chat_id,
                        external_items,
                    )

            async with self._workspace_lock(workspace_id):
                manifest = self.manifests.load_chat(workspace_id, chat_id)
                if manifest is None:
                    raise ScratchpadError(
                        "scratchpad_chat_not_found",
                        "Scratchpad Chat manifest not found",
                        status_code=404,
                    )
                require_owner(manifest.owner_id, owner_id, resource="Chat")
                # Resolve exactly the snapshot that was authorized above. In
                # the administrative ``refs=None`` case, a concurrent claim
                # must not introduce a new external ref between the check and
                # projection.
                selected = self._select_chat_refs(manifest, selected_identities)
                root = chat_scratchpad_dir(self.data_root, workspace_id, chat_id)
                resolved = await anyio.to_thread.run_sync(
                    resolve_chat_items,
                    root,
                    selected,
                )
                return ScratchpadRunScope(
                    workspace_id=workspace_id,
                    chat_id=chat_id,
                    runtime_data_root=self.data_root.resolve(),
                    root=root.resolve(),
                    work_dir=chat_scratchpad_work_dir(
                        self.data_root,
                        workspace_id,
                        chat_id,
                    ).resolve(),
                    references=resolved,
                )
        except ScratchpadManifestError as exc:
            raise manifest_error(exc) from exc

    async def resolve_chat_refs(
        self,
        workspace_id: str,
        chat_id: str,
        refs: Sequence[ScratchRefInput],
    ) -> list[ScratchResolvedRef]:
        scope = await self.bind_chat(workspace_id, chat_id, refs)
        return scope.references

    def _select_chat_refs(
        self,
        manifest: ChatScratchpadManifest,
        requested: list[ScratchRefInput] | None,
    ) -> list[ScratchChatItem]:
        if requested is None:
            return list(manifest.references.values())
        selected: list[ScratchChatItem] = []
        for identity in requested:
            item = manifest.references.get(identity.ref_id)
            if item is None:
                raise ScratchpadError(
                    "scratchpad_reference_not_found",
                    "Scratchpad reference is not available in this Chat",
                    status_code=404,
                )
            if item.scratch_type != identity.scratch_type:
                raise ScratchpadError(
                    "scratch_reference_mismatch",
                    "Scratchpad token type does not match its Chat manifest reference",
                    status_code=409,
                )
            selected.append(item)
        return selected

    async def fork_chat(
        self,
        workspace_id: str,
        source_chat_id: str,
        target_chat_id: str,
        refs: Sequence[ScratchRefInput],
    ) -> ChatScratchpadManifest:
        """Copy branch-reachable references between two published Chats."""

        return await self._snapshot_chat_fork(
            workspace_id,
            source_chat_id,
            target_chat_id,
            refs,
            target_must_exist=True,
        )

    async def prepare_fork_chat(
        self,
        workspace_id: str,
        source_chat_id: str,
        target_chat_id: str,
        refs: Sequence[ScratchRefInput],
    ) -> ChatScratchpadManifest:
        """Prepare Scratchpad state before an atomically published Chat fork.

        The target ID must not identify a published Chat.  The caller creates
        that Chat only after this method, message files, and metadata have all
        completed successfully.
        """

        return await self._snapshot_chat_fork(
            workspace_id,
            source_chat_id,
            target_chat_id,
            refs,
            target_must_exist=False,
        )

    async def _snapshot_chat_fork(
        self,
        workspace_id: str,
        source_chat_id: str,
        target_chat_id: str,
        refs: Sequence[ScratchRefInput],
        *,
        target_must_exist: bool,
    ) -> ChatScratchpadManifest:
        """Snapshot branch-reachable references into a newly forked Chat.

        The caller derives ``refs`` from the target Chat's copied active
        history.  This keeps plain token text inert and avoids carrying
        references that were after the fork point or compacted out of model
        context.  Canonical objects are copied; source and target Chats never
        share mutable inode data.
        """

        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        source_chat_id = validate_runtime_id(source_chat_id, "chat")
        target_chat_id = validate_runtime_id(target_chat_id, "chat")
        await self._require_chat_owner(workspace_id, source_chat_id, owner_id)
        if target_must_exist:
            await self._require_chat_owner(workspace_id, target_chat_id, owner_id)
        elif self.chat_ownership_resolver is not None:
            try:
                await self.chat_ownership_resolver(target_chat_id)
            except (KeyError, LookupError):
                pass
            else:
                raise ScratchpadError(
                    "scratchpad_fork_target_exists",
                    "Scratchpad fork target Chat already exists",
                    status_code=409,
                )
        requested = normalize_ref_inputs(refs)
        if source_chat_id == target_chat_id:
            raise ScratchpadError(
                "scratchpad_invalid_fork",
                "Scratchpad source and target Chats must differ",
                status_code=422,
            )

        try:
            async with self._workspace_lock(workspace_id):
                self._ensure_chat_dirs(workspace_id, source_chat_id)
                source = self.manifests.load_chat(workspace_id, source_chat_id)
                if source is None:
                    if requested:
                        raise ScratchpadError(
                            "scratchpad_reference_not_found",
                            "Source Chat has no Scratchpad references",
                            status_code=404,
                        )
                    source = ChatScratchpadManifest(
                        workspace_id=workspace_id,
                        chat_id=source_chat_id,
                        owner_id=owner_id,
                    )
                else:
                    require_owner(source.owner_id, owner_id, resource="Chat")
                self._ensure_chat_dirs(workspace_id, target_chat_id)
                target = self.manifests.load_chat(workspace_id, target_chat_id)
                if target is None:
                    target = ChatScratchpadManifest(
                        workspace_id=workspace_id,
                        chat_id=target_chat_id,
                        owner_id=owner_id,
                    )
                else:
                    if not target_must_exist:
                        raise ScratchpadError(
                            "scratchpad_fork_target_exists",
                            "Scratchpad fork target was already prepared",
                            status_code=409,
                        )
                    require_owner(target.owner_id, owner_id, resource="Chat")

                references = dict(target.references)
                for source_item in self._select_chat_refs(source, requested):
                    agent_path: str | None = None
                    if isinstance(source_item.target, LocalContentTarget):
                        source_object = chat_scratchpad_object_path(
                            self.data_root,
                            workspace_id,
                            source_chat_id,
                            source_item.target.sha256,
                        )
                        await anyio.to_thread.run_sync(
                            partial(
                                require_regular_file,
                                source_object,
                                code="scratchpad_content_missing",
                            )
                        )
                        target_object = chat_scratchpad_object_path(
                            self.data_root,
                            workspace_id,
                            target_chat_id,
                            source_item.target.sha256,
                        )
                        await anyio.to_thread.run_sync(
                            partial(
                                install_immutable,
                                source_object,
                                target_object,
                                sha256=source_item.target.sha256,
                            )
                        )
                        exposed_dir = chat_scratchpad_inputs_dir(
                            self.data_root,
                            workspace_id,
                            target_chat_id,
                        )
                        exposed = exposed_dir / agent_filename(
                            source_item.ref_id,
                            source_item.display_name,
                            source_item.target.media_type,
                        )
                        await anyio.to_thread.run_sync(
                            partial(
                                install_immutable,
                                target_object,
                                exposed,
                                sha256=source_item.target.sha256,
                            )
                        )
                        target_root = chat_scratchpad_dir(
                            self.data_root,
                            workspace_id,
                            target_chat_id,
                        )
                        agent_path = exposed.relative_to(target_root).as_posix()

                    copied = ScratchChatItem(
                        **ref_payload(source_item),
                        state=source_item.state,
                        source_draft_id=source_item.source_draft_id,
                        agent_path=agent_path,
                        message_ids=list(source_item.message_ids),
                        created_at=source_item.created_at,
                        updated_at=utc_now(),
                    )
                    existing = references.get(copied.ref_id)
                    if existing is not None and (
                        not same_ref(existing, copied)
                        or existing.state != copied.state
                        or existing.agent_path != copied.agent_path
                    ):
                        raise ScratchpadError(
                            "scratchpad_reference_conflict",
                            "Target Chat contains different Scratchpad metadata",
                            status_code=409,
                        )
                    references[copied.ref_id] = copied

                updated = ChatScratchpadManifest(
                    **target.model_dump(exclude={"references", "updated_at"}),
                    references=references,
                    updated_at=utc_now(),
                )
                self.manifests.save_chat(updated)
                return updated
        except ScratchpadManifestError as exc:
            raise manifest_error(exc) from exc
