import { describe, expect, test } from "bun:test";
import { DeadlineError, retryOnDeadline } from "./deadline";

const never = () => new Promise<string>(() => {});

describe("retryOnDeadline", () => {
  test("retries once after a timeout and returns the retry's value", async () => {
    let calls = 0;
    const result = await retryOnDeadline(() => (++calls === 1 ? never() : Promise.resolve("second")), 10, "x");
    expect(result).toBe("second");
    expect(calls).toBe(2);
  });

  test("throws DeadlineError when both attempts time out", async () => {
    let calls = 0;
    await expect(
      retryOnDeadline(
        () => {
          calls++;
          return never();
        },
        10,
        "x",
      ),
    ).rejects.toBeInstanceOf(DeadlineError);
    expect(calls).toBe(2);
  });

  test("does not retry a real (non-deadline) failure", async () => {
    let calls = 0;
    await expect(
      retryOnDeadline(
        () => {
          calls++;
          return Promise.reject(new Error("real"));
        },
        50,
        "x",
      ),
    ).rejects.toThrow("real");
    expect(calls).toBe(1);
  });
});
