import { describe, expect, it } from "vitest";
import { PROVIDER_ID } from "../src/engine/constants.js";
import { buildOmpModelsConfig } from "../src/engine/tools/omp.js";
import { buildPiModelsConfig } from "../src/engine/tools/pi.js";
import { testModel } from "./fixtures.js";

const MODELS = [
  testModel("text-only", { input: ["text"], output: ["text"] }),
  testModel("vision", { input: ["text", "image"], output: ["text"] }),
  testModel("multimodal", { input: ["text", "image", "video", "audio", "pdf"], output: ["text"] }),
  testModel("no-image", { input: ["text", "video", "pdf"], output: ["text"] }),
];

const EXPECTED_INPUT: Record<string, string[]> = {
  "text-only": ["text"],
  vision: ["text", "image"],
  multimodal: ["text", "image"],
  "no-image": ["text"],
};

function inputsById(models: Array<{ id: string; input: string[] }>): Record<string, string[]> {
  return Object.fromEntries(models.map((model) => [model.id, model.input]));
}

describe("pi model input modalities", () => {
  it("advertises image input only for catalog models that accept images", () => {
    const config = buildPiModelsConfig({}, MODELS) as any;
    expect(inputsById(config.providers[PROVIDER_ID].models)).toEqual(EXPECTED_INPUT);
  });

  it("overrides a stale text-only input from an existing user models.json", () => {
    const existing = {
      providers: { [PROVIDER_ID]: { models: [{ id: "vision", input: ["text"], custom: true }] } },
    };
    const config = buildPiModelsConfig(existing, MODELS) as any;
    const vision = config.providers[PROVIDER_ID].models.find((model: any) => model.id === "vision");
    expect(vision).toMatchObject({ input: ["text", "image"], custom: true });
  });
});

describe("oh my pi model input modalities", () => {
  it("advertises image input only for catalog models that accept images", () => {
    const config = buildOmpModelsConfig(MODELS) as any;
    expect(inputsById(config.providers[PROVIDER_ID].models)).toEqual(EXPECTED_INPUT);
  });
});
