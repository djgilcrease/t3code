import { expect, it } from "@effect/vitest";
import * as PluginThreads from "./PluginThreads.ts";

it("keeps the first message and the newest ones when a conversation is too long to copy", () => {
  const messages = Array.from({ length: 2_500 }, (_, index) => ({
    role: "user" as const,
    text: `message ${index}`,
    createdAt: "1970-01-01T00:00:00.000Z",
  }));
  const bounded = PluginThreads.boundPortableMessages(messages);
  expect(bounded.omitted).toBe(500);
  expect(bounded.messages).toHaveLength(2_000);
  expect(bounded.messages[0]?.text).toBe("message 0");
  expect(bounded.messages.at(-1)?.text).toBe("message 2499");
});
