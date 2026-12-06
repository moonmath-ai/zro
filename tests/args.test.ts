import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.js";

describe("the direct command language", () => {
  it("offers login choices by default and keeps manual entry available", () => {
    expect(parseArgs(["login"])).toEqual({
      command: "login",
      apiKey: undefined,
      method: "choose",
      openBrowser: true,
      output: "human"
    });
    expect(parseArgs(["login", "--manual", "--no-browser"])).toMatchObject({
      command: "login",
      method: "manual",
      openBrowser: false
    });
  });

  it("does not keep the old authentication command aliases", () => {
    expect(() => parseArgs(["connect"])).toThrow('Unknown command "connect"');
    expect(() => parseArgs(["disconnect"])).toThrow('Unknown command "disconnect"');
  });

  it("launches a tool directly with a short model flag", () => {
    expect(parseArgs(["codex", "-m", "glm-5.3", "exec", "hello"])).toEqual({
      command: "launch",
      tool: "codex",
      model: "glm-5.3",
      apiKey: undefined,
      dryRun: false,
      output: "human",
      extraArgs: ["exec", "hello"]
    });
  });

  it("selects a queue independently from the model", () => {
    expect(parseArgs(["launch", "claude", "--model", "glm-5.3", "--queue", "FAST"])).toMatchObject({
      command: "launch",
      tool: "claude",
      model: "glm-5.3",
      queue: "fast",
    });
    expect(parseArgs(["codex", "-q", "team_1"])).toMatchObject({ queue: "team_1" });
    expect(parseArgs(["again", "--queue=slow"])).toMatchObject({ queue: "slow" });
  });

  it("rejects unsafe queue names", () => {
    expect(() => parseArgs(["claude", "--queue", ""])).toThrow("needs a value");
    expect(() => parseArgs(["claude", "--queue", "fast queue"])).toThrow("--queue expects");
    expect(() => parseArgs(["claude", "--queue", "fast\r\nx-admin: yes"])).toThrow("--queue expects");
  });

  it("supports memorable tool aliases and dry runs", () => {
    expect(parseArgs(["oc", "--dry-run"])).toMatchObject({
      command: "launch",
      tool: "opencode",
      dryRun: true
    });
    expect(parseArgs(["oc2", "--dry-run"])).toMatchObject({
      command: "launch",
      tool: "opencode2",
      dryRun: true
    });
    expect(parseArgs(["kc", "--dry-run"])).toMatchObject({
      command: "launch",
      tool: "kilo",
      dryRun: true
    });
    expect(parseArgs(["kilocode", "--", "--help"])).toMatchObject({
      command: "launch",
      tool: "kilo",
      extraArgs: ["--help"]
    });
    expect(parseArgs(["oh-my-pi", "--", "models", "zro"])).toMatchObject({
      command: "launch",
      tool: "omp",
      extraArgs: ["models", "zro"]
    });
    expect(parseArgs(["ohmypi", "--dry-run"])).toMatchObject({
      command: "launch",
      tool: "omp",
      dryRun: true
    });
  });

  it("keeps the old launch shape as a migration path", () => {
    expect(parseArgs(["launch", "claude", "--", "--debug"])).toMatchObject({
      command: "launch",
      tool: "claude",
      extraArgs: ["--debug"]
    });
  });

  it("rejects the removed preview flags before the passthrough separator", () => {
    expect(() => parseArgs(["launch", "claude", "--inspect"])).toThrow("Use --dry-run");
    expect(() => parseArgs(["launch", "claude", "--print"])).toThrow("Use --dry-run");
    expect(parseArgs(["launch", "claude", "--", "--print"])).toMatchObject({
      command: "launch",
      tool: "claude",
      dryRun: false,
      extraArgs: ["--print"]
    });
  });

  it("parses repeated claude alias overrides and normalizes slot names", () => {
    expect(parseArgs(["claude", "--alias", "opus=glm-5.3", "--alias=haiku=deepseek-v4.1-flash"])).toMatchObject({
      command: "launch",
      tool: "claude",
      aliases: { OPUS: "glm-5.3", HAIKU: "deepseek-v4.1-flash" }
    });
    expect(parseArgs(["claude", "--alias", "Opus=glm-5.3"])).toMatchObject({
      aliases: { OPUS: "glm-5.3" }
    });
    expect(parseArgs(["claude", "--alias", "haiku="])).toMatchObject({
      aliases: { HAIKU: "" }
    });
  });

  it("rejects malformed alias overrides", () => {
    expect(() => parseArgs(["claude", "--alias", "opus"])).toThrow("--alias expects SLOT=MODEL");
    expect(() => parseArgs(["claude", "--alias=opus"])).toThrow("--alias expects SLOT=MODEL");
    expect(() => parseArgs(["claude", "--alias", "=glm-5.3"])).toThrow("--alias expects SLOT=MODEL");
    expect(() => parseArgs(["claude", "--alias"])).toThrow("needs a value");
  });

  it("maps update to a zro self-upgrade", () => {
    expect(parseArgs(["update"])).toEqual({
      command: "install",
      upgrade: true
    });
    expect(parseArgs(["update", "--version", "0.3.0"])).toEqual({
      command: "install",
      upgrade: true,
      version: "0.3.0"
    });
    expect(() => parseArgs(["update", "claude"])).toThrow("Unexpected argument for install: claude");
  });

  it("parses install, upgrade, and pinned harness versions", () => {
    expect(parseArgs(["install", "claude@2.1.105"])).toEqual({
      command: "install",
      tool: "claude",
      upgrade: false,
      version: "2.1.105"
    });
    expect(parseArgs(["install", "--upgrade"])).toEqual({
      command: "install",
      tool: undefined,
      upgrade: true,
      version: undefined
    });
    expect(parseArgs(["claude", "--install"])).toMatchObject({
      command: "launch",
      tool: "claude",
      install: true
    });
    expect(() => parseArgs(["install", "claude@2.1.105", "--upgrade"]))
      .toThrow("either a pinned version or --upgrade");
  });

  it("turns JSON launches into secret-safe previews", () => {
    expect(parseArgs(["pi", "--json"])).toMatchObject({
      command: "launch",
      tool: "pi",
      dryRun: true,
      output: "json"
    });
  });

  it("returns a useful error for an unknown tool", () => {
    expect(() => parseArgs(["cursor"])).toThrow('Unknown command "cursor"');
  });

  it("parses feedback with an optional message and JSON output", () => {
    expect(parseArgs(["feedback", "it is great"])).toEqual({
      command: "feedback",
      message: "it is great",
      output: "human",
    });
    expect(parseArgs(["feedback"])).toEqual({
      command: "feedback",
      message: undefined,
      output: "human",
    });
    expect(parseArgs(["feedback", "--json"])).toEqual({
      command: "feedback",
      message: undefined,
      output: "json",
    });
  });
});

describe("alternate inference endpoint arguments", () => {
  it("parses inference URL overrides and no-auth mode", () => {
    expect(parseArgs([
      "claude",
      "--inference-url",
      "https://gateway.example/v1/",
      "--no-auth",
    ])).toMatchObject({
      command: "launch",
      tool: "claude",
      inferenceUrl: "https://gateway.example",
      noAuth: true,
    });
    expect(parseArgs([
      "models",
      "--no-auth",
      "--inference-url=https://gateway.example/v1",
    ])).toMatchObject({
      command: "models",
      noAuth: true,
      inferenceUrl: "https://gateway.example",
    });
  });

  it("rejects an invalid inference URL while parsing", () => {
    expect(() => parseArgs(["claude", "--inference-url", "ftp://gateway.example"]))
      .toThrow("Use an http(s) URL");
    expect(() => parseArgs(["claude", "--inference-url"]))
      .toThrow("--inference-url needs a value");
  });
});

describe("E2EE arguments and proxy command", () => {
  it("parses --e2ee and --e2ee-root-pubkey on tool launch and again", () => {
    expect(parseArgs(["pi", "--e2ee", "--e2ee-root-pubkey", "root123"])).toMatchObject({
      command: "launch",
      tool: "pi",
      e2ee: true,
      e2eeRootPubkey: "root123",
    });
    expect(parseArgs(["again", "--e2ee", "--e2ee-root-pubkey=root456"])).toMatchObject({
      command: "again",
      e2ee: true,
      e2eeRootPubkey: "root456",
    });
  });

  it("parses proxy command options and rejects invalid ports or extra args", () => {
    expect(parseArgs(["proxy"])).toEqual({
      command: "proxy",
      host: "127.0.0.1",
      port: 8787,
      output: "human",
    });
    expect(parseArgs([
      "proxy",
      "--host",
      "127.0.0.1",
      "-p",
      "9999",
      "--inference-url=https://gateway.example/v1",
      "--e2ee-root-pubkey",
      "root789",
      "--json",
    ])).toEqual({
      command: "proxy",
      host: "127.0.0.1",
      port: 9999,
      inferenceUrl: "https://gateway.example",
      e2eeRootPubkey: "root789",
      output: "json",
    });
    expect(() => parseArgs(["proxy", "--port", "70000"])).toThrow("Invalid port");
    expect(() => parseArgs(["proxy", "extra"])).toThrow("Unexpected argument for proxy");
  });
});
