import assert from "node:assert/strict";
import test from "node:test";
import { addRuntimeInterceptor } from "cairnly-runtime-bindings/api";
import { configureRuntimeAuthToken } from "cairnly-runtime-bindings/runtime-auth";
import { httpResponse } from "../src/shared/http.ts";
import {
  fetchGitlabStatus,
  saveGitlabToken,
  deleteGitlabToken,
  fetchGitlabRawToken,
  postMrDiscussionReply,
  syncMrHubTokensToRuntime,
} from "../src/renderer/src/features/mr-hub/api.ts";

test("MR Hub authenticates runtime requests and preserves bodies and structured errors", async (t) => {
  const local = "http://127.0.0.1:51001",
    remote = "http://127.0.0.1:51002";
  const original = globalThis.fetch,
    requests: Request[] = [];
  let status = 200;
  const errors: string[] = [];
  const removeInterceptor = addRuntimeInterceptor({
    onError: (error) => {
      errors.push(error.code);
    },
  });
  t.after(removeInterceptor);
  configureRuntimeAuthToken("local-fixture", local);
  configureRuntimeAuthToken("remote-fixture", remote);
  t.after(() => {
    globalThis.fetch = original;
    configureRuntimeAuthToken(null, local);
    configureRuntimeAuthToken(null, remote);
  });
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    requests.push(req.clone());
    assert.equal(
      req.headers.get("Authorization"),
      new URL(req.url).origin === local
        ? "Bearer local-fixture"
        : "Bearer remote-fixture",
    );
    assert.ok(req.headers.get("X-Cairnly-Client-Name"));
    return new Response(
      status === 204
        ? null
        : JSON.stringify(
            status === 200
              ? {
                  connected: true,
                  token: "pat-fixture",
                  gitlab_url: "https://gitlab.example",
                }
              : {
                  detail: {
                    code: "runtime_transport_unauthorized",
                    message: "Missing or invalid bearer token",
                  },
                },
          ),
      { status, headers: { "Content-Type": "application/json" } },
    );
  };
  assert.equal((await fetchGitlabStatus(local)).connected, true);
  await saveGitlabToken(remote, "pat-fixture", "https://gitlab.example");
  assert.deepEqual(await requests.at(-1)!.json(), {
    token: "pat-fixture",
    gitlab_url: "https://gitlab.example",
  });
  await postMrDiscussionReply(local, 1, 2, "id/with slash", { body: "hello" });
  assert.ok(requests.at(-1)!.url.includes("id%2Fwith%20slash/reply"));
  assert.deepEqual(await requests.at(-1)!.json(), {
    body: "hello",
    resolve: false,
  });
  await syncMrHubTokensToRuntime(local, remote);
  status = 412;
  assert.equal(await fetchGitlabRawToken(local), null);
  status = 401;
  await assert.rejects(
    fetchGitlabStatus(local),
    /Missing or invalid bearer token/,
  );
  await assert.rejects(
    fetchGitlabRawToken(local),
    /Missing or invalid bearer token/,
  );
  assert.ok(errors.includes("runtime_transport_unauthorized"));
  status = 204;
  await deleteGitlabToken(local);
});

test("raw Ky scopes credentials, observes rotation, and preserves response statuses", async (t) => {
  const base = "http://127.0.0.1:51003",
    original = globalThis.fetch,
    observed: Array<string | null> = [];
  t.after(() => {
    globalThis.fetch = original;
    configureRuntimeAuthToken(null, base);
  });
  globalThis.fetch = async (input, init) => {
    observed.push(new Request(input, init).headers.get("Authorization"));
    return new Response("missing", { status: 404 });
  };
  configureRuntimeAuthToken("first-fixture", base);
  assert.equal((await httpResponse(base + "/health")).status, 404);
  configureRuntimeAuthToken("rotated-fixture", base);
  await httpResponse(base + "/health");
  await httpResponse("https://external.example/download");
  await httpResponse("cairnly-file://workspace/document.pptx");
  assert.deepEqual(observed, [
    "Bearer first-fixture",
    "Bearer rotated-fixture",
    null,
    null,
  ]);
});
