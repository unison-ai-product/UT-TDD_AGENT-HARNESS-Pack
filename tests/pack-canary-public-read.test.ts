import { describe, expect, it, vi } from "vitest";

type Fetcher = (url: string, options: RequestInit) => Promise<Response>;
const modulePath = "../scripts/pack-canary-public-read.mjs";
const { resolvePublishedAsset, readPublishedAsset } = (await import(modulePath)) as {
  resolvePublishedAsset: (id: number, fetcher: Fetcher) => Promise<Buffer>;
  readPublishedAsset: (id: number, read: (kind: string, value: number) => Buffer) => Buffer;
};

const endpoint =
  "https://api.github.com/repos/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack/releases/assets/42";

describe("public asset response", () => {
  it("passes only a valid asset ID to the injected synchronous worker", () => {
    const read = vi.fn(() => Buffer.from("bytes"));
    expect(readPublishedAsset(42, read).toString()).toBe("bytes");
    expect(read).toHaveBeenCalledExactlyOnceWith("asset", 42);
    expect(() => readPublishedAsset(0, read)).toThrow("invalid-asset-id");
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("accepts a direct JSON manifest", async () => {
    const fetcher = vi.fn(
      async (_url: string, _options: RequestInit) =>
        new Response('{"manifest":true}', { headers: { "content-type": "application/json" } }),
    );
    expect((await resolvePublishedAsset(42, fetcher)).toString()).toBe('{"manifest":true}');
    expect(fetcher.mock.calls[0][0]).toBe(endpoint);
    expect(fetcher.mock.calls[0][1]).toMatchObject({
      headers: { Accept: "application/octet-stream" },
      redirect: "manual",
    });
  });
  it("follows an HTTPS redirect from the canonical asset ID", async () => {
    const fetcher = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://release-assets.githubusercontent.com/asset" },
        }),
      )
      .mockResolvedValueOnce(new Response("bytes"));
    expect((await resolvePublishedAsset(42, fetcher)).toString()).toBe("bytes");
    expect(fetcher.mock.calls[0][0]).toBe(endpoint);
    expect(fetcher.mock.calls[0][1]).toMatchObject({
      headers: { Accept: "application/octet-stream" },
      redirect: "manual",
    });
    expect(fetcher.mock.calls[1][0]).toBe("https://release-assets.githubusercontent.com/asset");
    expect(fetcher.mock.calls[1][1].redirect).toBe("error");
  });
  it("rejects a redirect outside the release asset service before making another request", async () => {
    const fetcher = vi
      .fn<Fetcher>()
      .mockResolvedValue(
        new Response(null, { status: 302, headers: { location: "https://example.com/asset" } }),
      );
    await expect(resolvePublishedAsset(42, fetcher)).rejects.toThrow("asset-redirect-invalid");
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it("rejects metadata JSON returned for the asset ID", async () => {
    const fetcher = vi.fn(
      async (_url: string, _options: RequestInit) =>
        new Response(
          JSON.stringify({
            id: 42,
            url: endpoint,
            browser_download_url: "https://github.com/example",
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );
    await expect(resolvePublishedAsset(42, fetcher)).rejects.toThrow("asset-metadata-response");
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0][0]).toBe(endpoint);
    expect(fetcher.mock.calls[0][1]).toMatchObject({
      headers: { Accept: "application/octet-stream" },
      redirect: "manual",
    });
  });
});
