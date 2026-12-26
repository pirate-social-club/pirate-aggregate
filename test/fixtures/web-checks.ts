import assert from "node:assert/strict";
import type { Page } from "playwright";

// Admit real reads one at a time. Repeated checks of the same URL have
// separate dispatch and delivery gates. All later retries stay pending.
export async function gateReads(page: Page) {
  const calls = await page.evaluateHandle(() => {
    const send = window.fetch.bind(window);
    const reads: {
      url: string; dispatch: () => void; deliver: () => void; response?: Response;
    }[] = [];
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const dispatch = Promise.withResolvers<void>();
      const deliver = Promise.withResolvers<void>();
      const index = reads.push({ url, dispatch: () => dispatch.resolve(), deliver: () => deliver.resolve() }) - 1;
      const signal = init?.signal;
      signal?.throwIfAborted();
      signal?.addEventListener("abort", () => {
        dispatch.reject(signal.reason);
        deliver.resolve();
      }, { once: true });
      await dispatch.promise;
      window.observedJson.delete(url);
      const response = await send(input, init);
      await response.clone().arrayBuffer();
      reads[index].response = response;
      await deliver.promise;
      return response;
    };
    return reads;
  });

  async function read(index: number, url: string) {
    await page.waitForFunction(({ calls, index }) => calls.length > index, { calls, index });
    assert.equal(await calls.evaluate((r, i) => r[i].url, index), url);
    const [response] = await Promise.all([
      page.waitForResponse(url), calls.evaluate((r, i) => r[i].dispatch(), index),
    ]);
    await page.waitForFunction(({ calls, index }) => !!calls[index].response, { calls, index });
    return response;
  }

  // Navigation can suspend the old document immediately after delivery.
  // In that case observe the destination rather than waiting in the old page.
  const deliver = (index: number) => calls.evaluate((r, i) => r[i].deliver(), index);

  async function release(index: number) {
    await deliver(index);
    // The client reads the original successful body and releases its lock.
    // Merely receiving headers or finishing the observer clone is too early.
    await page.waitForFunction(({ calls, index }) => {
      const response = calls[index].response!;
      return !response.ok || (response.bodyUsed && !response.body?.locked);
    }, { calls, index });
  }

  const count = () => calls.evaluate(r => r.length);
  return { read, release, deliver, count };
}
