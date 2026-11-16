import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { settle } from "@/lib/settle";
import {
  BotMessageSquare,
  ChevronDown,
  Loader2,
  Trash2,
  UserRound,
} from "lucide-react";
import { Button } from "@/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/ui/dialog";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/ui/form-field";
import { Input } from "@/ui/input";
import { Textarea } from "@/ui/textarea";
import { InlineError } from "@/ui/empty-state";
import { Avatar, AvatarFallback } from "@/ui/avatar";
import { Separator } from "@/ui/separator";
import { personalBotErrorKey } from "./personal-bot-errors";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/ui/collapsible";
import {
  addPersonalBot,
  removePersonalBot,
  type BotsConnection,
  type CompanyBot,
} from "./api";

export function PersonalBotDialog({
  connection,
  remove,
  onClose,
  onAdded,
  onRemoved,
}: {
  connection: BotsConnection;
  remove?: CompanyBot;
  onClose: () => void;
  onAdded: (bot: CompanyBot) => void;
  onRemoved: (id: string) => void;
}) {
  const { t } = useTranslation("bots");
  const id = useId();
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (request.current || !connection.enabled || !connection.isCurrent())
      return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setError(null);
    const outcome = await settle(async () => {
      if (remove) {
        await removePersonalBot(connection, remove.id, controller.signal);
        onRemoved(remove.id);
      } else {
        const bot = await addPersonalBot(
          connection,
          {
            kind: "a2a",
            agent_card_url: url.trim(),
            name: name.trim(),
            description: description.trim(),
          },
          controller.signal,
        );
        onAdded(bot);
      }
      onClose();
    });
    request.current = null;
    if (!controller.signal.aborted) setPending(false);
    if (!outcome.ok) {
      if (!controller.signal.aborted && connection.isCurrent())
        setError(outcome.error);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-w-md gap-5 p-5">
        <DialogHeader className="flex-row items-start gap-3 pr-5">
          <Avatar className="size-10" aria-hidden>
            <AvatarFallback>
              {remove ? (
                <Trash2 className="size-5" />
              ) : (
                <BotMessageSquare className="size-5" />
              )}
            </AvatarFallback>
          </Avatar>
          <div className="flex min-w-0 flex-col gap-1.5 pt-0.5">
            <DialogTitle>
              {t(remove ? "remove_title" : "add_title")}
            </DialogTitle>
            <DialogDescription>
              {remove ? t("remove_hint", { name: remove.name }) : t("add_hint")}
            </DialogDescription>
          </div>
        </DialogHeader>
        <form
          onSubmit={(event) => void submit(event)}
          className="flex flex-col gap-4"
        >
          {!remove && (
            <FieldGroup className="gap-3">
              <Field data-invalid={Boolean(error)}>
                <FieldLabel htmlFor={`${id}-url`}>
                  {t("agent_card_url")}
                </FieldLabel>
                <Input
                  id={`${id}-url`}
                  type="url"
                  className="h-9"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={url}
                  required
                  maxLength={4096}
                  placeholder="https://agent.example/.well-known/agent-card.json"
                  aria-invalid={Boolean(error)}
                  aria-describedby={`${id}-help`}
                  onChange={(event) => {
                    setUrl(event.target.value);
                    setError(null);
                  }}
                  disabled={pending}
                />
                <FieldDescription id={`${id}-help`}>
                  {t("agent_card_hint")}
                </FieldDescription>
              </Field>
              <Collapsible>
                <CollapsibleTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost-muted"
                      size="compact"
                      className="group w-full justify-between"
                      disabled={pending}
                    />
                  }
                >
                  {t("customize_bot")}
                  <ChevronDown
                    aria-hidden
                    data-icon="inline-end"
                    className="group-data-panel-open:rotate-180"
                  />
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <FieldGroup className="pt-3">
                    <Field>
                      <FieldLabel htmlFor={`${id}-name`}>
                        {t("personal_name")}
                      </FieldLabel>
                      <Input
                        id={`${id}-name`}
                        value={name}
                        maxLength={200}
                        placeholder={t("from_agent_card")}
                        onChange={(event) => setName(event.target.value)}
                        disabled={pending}
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor={`${id}-description`}>
                        {t("personal_description")}
                      </FieldLabel>
                      <Textarea
                        id={`${id}-description`}
                        value={description}
                        maxLength={2000}
                        placeholder={t("personal_description_placeholder")}
                        aria-describedby={`${id}-description-help`}
                        onChange={(event) => setDescription(event.target.value)}
                        disabled={pending}
                      />
                      <FieldDescription id={`${id}-description-help`}>
                        {t("personal_description_hint")}
                      </FieldDescription>
                    </Field>
                  </FieldGroup>
                </CollapsibleContent>
              </Collapsible>
            </FieldGroup>
          )}
          {error ? (
            <InlineError
              role="alert"
              message={t(personalBotErrorKey(error))}
            />
          ) : null}
          <Separator />
          <DialogFooter className="flex-row flex-wrap items-center justify-end">
            {!remove && (
              <p className="mr-auto flex items-center gap-1.5 text-2xs text-muted-foreground">
                <UserRound className="size-3" aria-hidden />
                {t("personal_scope")}
              </p>
            )}
            <Button variant="ghost" size="sm" type="button" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button
              type="submit"
              size="sm"
              variant={remove ? "destructive" : "default"}
              disabled={
                pending ||
                !connection.enabled ||
                (!remove && !url.trim())
              }
            >
              {pending && (
                <Loader2
                  data-icon="inline-start"
                  className="animate-spin motion-reduce:animate-none"
                />
              )}
              {t(
                pending
                  ? remove
                    ? "removing"
                    : "adding"
                  : remove
                    ? "remove_bot"
                    : "add_bot",
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
