import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CatalogAuthenticationError,
  CatalogUnavailableError,
  loadModelCatalog,
  modelCatalogCachePath,
  publicModelCatalogCachePath,
} from "../src/model-catalog.js";

const dynamicCatalog = {
  version: 1,
  default: "future-model",
  models: [
    {
      id: "future-model",
      displayName: "Future Model",
      contextWindow: 200_000,
      maxOutputTokens: 20_000,
      modalities: { input: ["text"], output: ["text"] },
      reasoning: {
        defaultLevel: "high",
        levels: [
          {
            id: "high",
            description: "Reason carefully",
            piLevel: "high",
            openCodeOptions: { reasoningEffort: "high" },
          },
        ],
      },
    },
  ],
};

describe("dynamic model catalog", () => {
  it("fetches an authenticated catalog and caches it", async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "zro-catalog-"));
    const env = { ZRO_AUTH_URL: "https://auth.zro.example" };
    const catalog = await loadModelCatalog({
      apiKey: "sk-secret",
      env,
      homeDir,
      fetch: async (input, init) => {
        expect(String(input)).toBe("https://auth.zro.example/api/cli/models");
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer sk-secret");
        return Response.json(dynamicCatalog);
      },
    });

    expect(catalog.default).toBe("future-model");
    expect(catalog.models[0].displayName).toBe("Future Model");
    expect(JSON.parse(await fs.readFile(
      modelCatalogCachePath({ env, homeDir }),
      "utf8",
    ))).toEqual(dynamicCatalog);
  });

  it("uses the cached catalog when the control plane is unavailable", async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "zro-catalog-cache-"));
    const env = {};
    const cachePath = modelCatalogCachePath({ env, homeDir });
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(cachePath, JSON.stringify(dynamicCatalog));

    const catalog = await loadModelCatalog({
      apiKey: "sk-secret",
      env,
      homeDir,
      fetch: async () => new Response(null, { status: 503 }),
    });

    expect(catalog.default).toBe("future-model");
  });

  it("requires a login when signed out with no cache", async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "zro-catalog-public-"));
    await expect(loadModelCatalog({
      env: {},
      homeDir,
      fetch: async () => new Response(null, { status: 500 }),
    })).rejects.toThrow("Run zro login");
  });

  it("never hides an explicit authentication rejection behind a cache", async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "zro-catalog-auth-"));
    const cachePath = modelCatalogCachePath({ env: {}, homeDir });
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(cachePath, JSON.stringify(dynamicCatalog));

    await expect(loadModelCatalog({
      apiKey: "sk-rejected",
      env: {},
      homeDir,
      fetch: async () => new Response(null, { status: 401 }),
    })).rejects.toBeInstanceOf(CatalogAuthenticationError);
    await expect(fs.stat(cachePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a malformed remote catalog", async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "zro-catalog-invalid-"));
    await expect(loadModelCatalog({
      apiKey: "sk-secret",
      env: {},
      homeDir,
      fetch: async () => Response.json({ version: 1, default: "missing", models: [] }),
    })).rejects.toThrow(/Could not reach the Zro model catalog \(The model catalog is empty\.\)/);
  });

  it("does not tell a signed-in user to log in when the catalog is unreachable", async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "zro-catalog-unreachable-"));
    const attempt = loadModelCatalog({
      apiKey: "sk-secret",
      env: {},
      homeDir,
      fetch: async () => new Response(null, { status: 500 }),
    });
    await expect(attempt).rejects.toBeInstanceOf(CatalogUnavailableError);
    await expect(attempt).rejects.not.toThrow("zro login");
  });

  it("intersects public metadata with authenticated gateway models for a custom inference root", async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "zro-catalog-custom-"));
    const env = {};
    const calls: Array<{ url: string; authorization: string | null }> = [];
    const multiCatalog = {
      version: 1,
      default: "future-model",
      models: [
        dynamicCatalog.models[0],
        {
          ...dynamicCatalog.models[0],
          id: "dedicated-model",
          displayName: "Dedicated Model",
        },
      ],
    };

    const catalog = await loadModelCatalog({
      apiKey: "sk-gateway-key",
      inferenceRoot: "https://gateway.example",
      env,
      homeDir,
      fetch: async (input, init) => {
        const url = String(input);
        calls.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
        if (url === "https://zro.moonmath.ai/api/cli/models/public") {
          return Response.json(multiCatalog);
        }
        if (url === "https://gateway.example/v1/models") {
          return Response.json({ data: [{ id: "zro/dedicated-model" }] });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    });

    expect(calls).toEqual([
      { url: "https://zro.moonmath.ai/api/cli/models/public", authorization: null },
      { url: "https://gateway.example/v1/models", authorization: "Bearer sk-gateway-key" },
    ]);
    expect(catalog.default).toBe("dedicated-model");
    expect(catalog.models.map((model) => model.id)).toEqual(["dedicated-model"]);
    expect(JSON.parse(await fs.readFile(publicModelCatalogCachePath({ env, homeDir }), "utf8")))
      .toEqual(multiCatalog);
    await expect(fs.stat(modelCatalogCachePath({ env, homeDir })))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("throws CatalogAuthenticationError when a custom inference gateway rejects the API key", async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "zro-catalog-custom-auth-"));
    const cachePath = modelCatalogCachePath({ env: {}, homeDir });
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(cachePath, JSON.stringify(dynamicCatalog));

    await expect(loadModelCatalog({
      apiKey: "sk-bad-gateway-key",
      inferenceRoot: "https://gateway.example",
      env: {},
      homeDir,
      fetch: async (input) => {
        const url = String(input);
        if (url === "https://zro.moonmath.ai/api/cli/models/public") {
          return Response.json(dynamicCatalog);
        }
        if (url === "https://gateway.example/v1/models") {
          return new Response(null, { status: 401 });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    })).rejects.toBeInstanceOf(CatalogAuthenticationError);
    await expect(fs.stat(cachePath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});