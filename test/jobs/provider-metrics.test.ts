import { beforeEach, describe, expect, it } from "vitest";
import { instrumentProviderClient } from "../../src/jobs/provider-metrics.ts";
import { metrics } from "../../src/observability/metrics.ts";
import { ProviderValidation } from "../../src/provider/index.ts";

function sample(text: string, name: string): number | undefined {
  const line = text.split("\n").find((entry) => entry.startsWith(name));
  if (!line) return undefined;
  return Number(line.slice(line.lastIndexOf(" ") + 1));
}

describe("instrumentProviderClient", () => {
  beforeEach(() => {
    metrics.reset();
  });

  it("records real outcomes and latency, and skips the stream method", async () => {
    const client = instrumentProviderClient({
      async context(): Promise<number> {
        return 7;
      },
      async anchor(): Promise<never> {
        throw new ProviderValidation("bad anchor");
      },
      async antEvents(): Promise<void> {},
    });

    expect(await client.context()).toBe(7);
    await expect(client.anchor()).rejects.toBeInstanceOf(ProviderValidation);
    await client.antEvents();

    const text = metrics.render();
    expect(
      sample(text, 'glyph_pool_provider_requests_total{operation="context",outcome="ok"}'),
    ).toBe(1);
    expect(
      sample(text, 'glyph_pool_provider_requests_total{operation="anchor",outcome="error"}'),
    ).toBe(1);
    expect(
      sample(text, 'glyph_pool_provider_errors_total{code="validation",operation="anchor"}'),
    ).toBe(1);
    expect(
      sample(text, 'glyph_pool_provider_request_duration_seconds_count{operation="context"}'),
    ).toBe(1);
    expect(
      sample(text, 'glyph_pool_provider_request_duration_seconds_count{operation="antEvents"}'),
    ).toBeUndefined();
  });
});
