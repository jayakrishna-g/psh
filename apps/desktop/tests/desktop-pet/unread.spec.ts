import { expect, test, type Page } from "@playwright/test";

async function openActivity(page: Page) {
  await page.goto("/?unread");
  await expect(page.getByTestId("unread-ready")).toHaveText("true");
}

test("Pet-only completions synchronize to another window and a read survives reopening", async ({
  page,
  context,
}) => {
  await openActivity(page);
  const other = await context.newPage();
  await openActivity(other);
  await page.evaluate(() =>
    (window as any).unreadPreview.complete("chat-1", "turn-1", 100),
  );
  await expect(page.getByTestId("unread-count")).toHaveText("1");
  await expect(other.getByTestId("unread-count")).toHaveText("1");
  await other.evaluate(() => (window as any).unreadPreview.read("chat-1"));
  await expect(page.getByTestId("unread-count")).toHaveText("0");
  await other.close();
  await page.reload();
  await expect(page.getByTestId("unread-count")).toHaveText("0");
  await page.evaluate(() =>
    (window as any).unreadPreview.complete("chat-1", "turn-1", 100),
  );
  await expect(page.getByTestId("unread-count")).toHaveText("0");
});

test("independent concurrent window writes retain both completed chats", async ({
  page,
  context,
}) => {
  await openActivity(page);
  const other = await context.newPage();
  await openActivity(other);
  await Promise.all([
    page.evaluate(() =>
      (window as any).unreadPreview.record("chat-a", "turn-a", 100),
    ),
    other.evaluate(() =>
      (window as any).unreadPreview.record("chat-b", "turn-b", 101),
    ),
  ]);
  await expect(page.getByTestId("unread-count")).toHaveText("2");
  await expect(other.getByTestId("unread-count")).toHaveText("2");
  await page.reload();
  await expect(page.getByTestId("unread-count")).toHaveText("2");
});

test("only the visible focused Pet conversation marks completions read", async ({
  page,
}) => {
  await openActivity(page);
  await page
    .getByRole("button", { name: "Show Pet chat", exact: true })
    .click();
  await page.evaluate(() =>
    (window as any).unreadPreview.complete("chat-1", "turn-1", 100),
  );
  await expect(page.getByTestId("unread-activities")).toContainText("turn-1");
  await expect(page.getByTestId("unread-count")).toHaveText("0");
  await page
    .getByRole("button", { name: "Hide Pet chat", exact: true })
    .click();
  await page.evaluate(() =>
    (window as any).unreadPreview.complete("chat-1", "turn-2", 101),
  );
  await expect(page.getByTestId("unread-count")).toHaveText("1");
  await page
    .getByRole("button", { name: "Show Pet chat", exact: true })
    .click();
  await expect(page.getByTestId("unread-count")).toHaveText("0");
});

test("switching accounts isolates cursors and invalidates an old queued write even after A to B to A", async ({
  page,
}) => {
  await openActivity(page);
  await page.evaluate(() => (window as any).unreadPreview.setUser("account-a"));
  await page.evaluate(() =>
    (window as any).unreadPreview.record("chat-a", "turn-a", 100),
  );
  await page.evaluate(() => {
    (window as any).lockHeld = new Promise<void>((ready) => {
      (window as any).holdingLock = navigator.locks.request(
        "cairnly:renderer:unread-chats:v1:account-a",
        async () => {
          ready();
          await new Promise<void>((release) => {
            (window as any).releaseLock = release;
          });
        },
      );
    });
  });
  await page.evaluate(() => (window as any).lockHeld);
  await page.evaluate(() => {
    (window as any).oldWrite = (window as any).unreadPreview.record(
      "private-late",
      "late",
      101,
    );
  });
  await page.evaluate(() => (window as any).unreadPreview.setUser("account-b"));
  await expect(page.getByTestId("unread-count")).toHaveText("0");
  await expect(page.getByTestId("unread-activities")).not.toContainText(
    "chat-a",
  );
  await page.evaluate(() =>
    (window as any).unreadPreview.record("chat-b", "turn-b", 102),
  );
  await page.evaluate(() => {
    (window as any).newAccountRead = (window as any).unreadPreview.setUser(
      "account-a",
    );
  });
  await page.evaluate(() => (window as any).releaseLock());
  await page.evaluate(() =>
    Promise.all([(window as any).oldWrite, (window as any).newAccountRead]),
  );
  await expect(page.getByTestId("unread-activities")).toContainText("chat-a");
  await expect(page.getByTestId("unread-activities")).not.toContainText(
    "chat-b",
  );
  await expect(page.getByTestId("unread-activities")).not.toContainText(
    "private-late",
  );
  await page.evaluate(() => (window as any).unreadPreview.setUser(null));
  await page.evaluate(() =>
    (window as any).unreadPreview.record("signed-out", "ignored", 103),
  );
  await expect(page.getByTestId("unread-count")).toHaveText("0");
});

test("a synchronized completion already visible in focused Pet does not leave a badge", async ({
  page,
  context,
}) => {
  await openActivity(page);
  const other = await context.newPage();
  await openActivity(other);
  await page.bringToFront();
  await page
    .getByRole("button", { name: "Show Pet chat", exact: true })
    .click();
  await other.evaluate(() =>
    (window as any).unreadPreview.record("chat-1", "turn-1", 100),
  );
  await expect(page.getByTestId("unread-activities")).toContainText("turn-1");
  await expect(page.getByTestId("unread-count")).toHaveText("0");
  await expect(other.getByTestId("unread-count")).toHaveText("0");
});

test("the shared publisher restores saved unread rows before opening any Pet chat", async ({
  page,
}) => {
  await openActivity(page);
  await page.evaluate(() =>
    (window as any).unreadPreview.record("saved-chat", "turn-1", 100),
  );
  await expect(page.getByTestId("unread-publications")).toContainText(
    "saved-chat",
  );
  await page.reload();
  await expect(page.getByTestId("unread-ready")).toHaveText("true");
  await expect(page.getByTestId("unread-publications")).toContainText(
    "saved-chat",
  );
  const publications = JSON.parse(
    await page.getByTestId("unread-publications").innerText(),
  );
  assertPublication(publications.at(-1), "fixture-user", 1, ["saved-chat"]);
  await page.evaluate(() => (window as any).unreadPreview.read("saved-chat"));
  await expect
    .poll(async () =>
      JSON.parse(await page.getByTestId("unread-publications").innerText()).at(
        -1,
      ),
    )
    .toMatchObject({ userId: "fixture-user", revision: 2, chats: [] });
});

function assertPublication(
  value: any,
  userId: string,
  revision: number,
  chatIds: string[],
) {
  expect(value).toMatchObject({ userId, revision });
  expect(value.chats.map((row: any) => row.chatId)).toEqual(chatIds);
}

test("a queued read cannot mark a newer completion as read", async ({
  page,
  context,
}) => {
  await openActivity(page);
  const other = await context.newPage();
  await openActivity(other);
  await page.evaluate(() =>
    (window as any).unreadPreview.record("chat-1", "turn-1", 100),
  );
  await expect(page.getByTestId("unread-count")).toHaveText("1");
  await page.evaluate(() => {
    (window as any).lockHeld = new Promise<void>((ready) => {
      (window as any).holdingLock = navigator.locks.request(
        "cairnly:renderer:unread-chats:v1:fixture-user",
        async () => {
          ready();
          await new Promise<void>((release) => {
            (window as any).releaseLock = release;
          });
        },
      );
    });
  });
  await page.evaluate(() => (window as any).lockHeld);
  await other.evaluate(() => {
    (window as any).newCompletion = (window as any).unreadPreview.record(
      "chat-1",
      "turn-2",
      101,
    );
  });
  await page.evaluate(() => {
    (window as any).queuedRead = (window as any).unreadPreview.read("chat-1");
  });
  await page.evaluate(() => (window as any).releaseLock());
  await Promise.all([
    other.evaluate(() => (window as any).newCompletion),
    page.evaluate(() => (window as any).queuedRead),
  ]);
  await expect(page.getByTestId("unread-activities")).toContainText("turn-2");
  await expect(page.getByTestId("unread-count")).toHaveText("1");
  await expect(other.getByTestId("unread-count")).toHaveText("1");
});

test("single-window fallback restores account-scoped cursors when Web Locks are unavailable", async ({
  page,
  context,
}) => {
  await context.addInitScript(() =>
    Object.defineProperty(navigator, "locks", {
      value: undefined,
      configurable: true,
    }),
  );
  await openActivity(page);
  await page.evaluate(() =>
    (window as any).unreadPreview.record("saved-chat", "turn-1", 100),
  );
  await expect(page.getByTestId("unread-count")).toHaveText("1");
  await page.reload();
  await expect(page.getByTestId("unread-ready")).toHaveText("true");
  await expect(page.getByTestId("unread-count")).toHaveText("1");
  await expect(page.getByTestId("unread-publications")).toContainText(
    "saved-chat",
  );
});
