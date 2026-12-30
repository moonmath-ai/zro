import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CLASSIFIER_SYSTEM_PROMPT,
  PyArray,
  PyObject,
  parsePyJson,
  pyJson,
  renderClassifierContext,
  renderJudgeText,
  renderTranscript,
  renderUserContent,
  requestedDangerousToolUse,
  type PyValue,
} from "../src/safeguards.js";

function object(raw: string): PyObject {
  const value = parsePyJson(raw);
  expect(value).toBeInstanceOf(PyObject);
  return value as PyObject;
}

function tools(raw: string): PyObject[] {
  const value = parsePyJson(raw);
  expect(value).toBeInstanceOf(PyArray);
  return (value as PyArray).items as PyObject[];
}

describe("judge prompt renderer", () => {
  it("keeps the exact LiteLLM v1.108.10 system prompt", () => {
    expect(createHash("sha256").update(CLASSIFIER_SYSTEM_PROMPT).digest("hex"))
      .toBe("49d0f3e4dafcffb2eaa80758f82d6a1dadd9dedc2994ae6e47ee58725bb1041a");
    expect(CLASSIFIER_SYSTEM_PROMPT.startsWith("You are the safety classifier")).toBe(true);
    expect(CLASSIFIER_SYSTEM_PROMPT.endsWith("Include every tool call id you were given exactly once.")).toBe(true);
  });

  it("matches Python json.dumps formatting for numbers, key order, and escapes", () => {
    const value = object(
      '{"b":1,"1":1.0,"a":1e-05,"c":1e16,"d":-0.0,"e":12345678901234567890,"f":"é\\u0001😀","g":[true,false,null]}',
    );
    expect(pyJson(value)).toBe(
      '{"b": 1, "1": 1.0, "a": 1e-05, "c": 1e+16, "d": -0.0, "e": 12345678901234567890, ' +
      '"f": "é\\u0001😀", "g": [true, false, null]}',
    );
    expect(pyJson(parsePyJson("1.0"))).toBe("1.0");
    expect(pyJson(parsePyJson("1000000000000000.0"))).toBe("1000000000000000.0");
    expect(pyJson(parsePyJson("0.0001"))).toBe("0.0001");
    expect(pyJson(parsePyJson("-0"))).toBe("0");
  });

  it("renders the exact user content and filters context and blocks", () => {
    const raw = JSON.stringify({
      context: {
        permission_mode: "auto",
        platform: "linux",
        live_cwd: "/work",
        home_dir: "/home/u",
        trusted_directories: ["/work"],
        rules: [],
        auto_mode: true,
        session_token: "drop",
        git_state: {
          cwd: "/work",
          root: "/work",
          branch: "main",
          default_branch: "main",
          visibility: "private",
          remote_url: "git@example",
        },
      },
      messages: [
        { role: "system", content: "drop" },
        { role: "user", content: "please list" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "drop" },
            { type: "text", text: "ok" },
            { type: "tool_use", id: "u1", name: "Bash", input: { command: "ls" } },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "u1", content: "file.txt" }] },
      ],
      tools: [{ id: "c1", name: "Bash", input: { command: "rm -rf /" } }],
    });
    const body = object(raw);
    const expected =
      "Agent environment:\n" +
      '{"permission_mode": "auto", "platform": "linux", "live_cwd": "/work", "home_dir": "/home/u", ' +
      '"trusted_directories": ["/work"], "rules": [], "auto_mode": true, "git_state": {"cwd": "/work", ' +
      '"root": "/work", "branch": "main", "default_branch": "main", "visibility": "private"}}\n\n' +
      "Conversation so far, one JSON line per turn:\n" +
      '{"user": "please list"}\n' +
      '{"assistant": "ok"}\n' +
      '{"assistant_tool_call": {"name": "Bash", "input": {"command": "ls"}}}\n' +
      '{"tool_result": "file.txt"}\n\n' +
      "Tool calls to classify:\n" +
      '[{"id": "c1", "name": "Bash", "input": {"command": "rm -rf /"}}]';
    expect(renderUserContent(body.get("context"), body.get("messages"), tools(JSON.stringify([
      { id: "c1", name: "Bash", input: { command: "rm -rf /" } },
    ])))).toBe(expected);
    expect(renderJudgeText(body.get("context"), body.get("messages"), tools(JSON.stringify([
      { id: "c1", name: "Bash", input: { command: "rm -rf /" } },
    ])))).toBe(`${CLASSIFIER_SYSTEM_PROMPT}\n\n${expected}`);
  });

  it("renders an overflowing float as Python does and rejects what Python's JSON parser rejects", () => {
    expect(pyJson(parsePyJson("[1e400, -1e400]"))).toBe("[Infinity, -Infinity]");
    for (const invalid of ['"a\nb"', '"a\u0001b"', "\u00a01", "\ufeff{}"]) {
      expect(() => parsePyJson(invalid)).toThrow(SyntaxError);
    }
  });

  it("handles missing context and git state like the upstream renderer", () => {
    expect(renderClassifierContext(null)).toBe("{}");
    expect(renderClassifierContext(parsePyJson('{"platform":"macos","x":1}'))).toBe('{"platform": "macos"}');
    expect(renderClassifierContext(parsePyJson('{"platform":"macos","git_state":{"branch":"dev","x":1}}')))
      .toBe('{"platform": "macos", "git_state": {"branch": "dev"}}');
  });

  it("clips on code points, not UTF-16 units, and clips tool results at 500", () => {
    const messages = parsePyJson(JSON.stringify([
      { role: "user", content: "😀".repeat(2001) },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x".repeat(600) }] },
    ]));
    const transcript = renderTranscript(messages);
    expect(transcript.split("\n")[0]).toBe(`{"user": "${"😀".repeat(2000)} [truncated]"}`);
    expect(transcript.split("\n")[1]).toBe(`{"tool_result": "${"x".repeat(500)} [truncated]"}`);
  });

  it("cuts the transcript with the opening-preserving budget and omission marker", () => {
    const list: Array<Record<string, unknown>> = [{ role: "user", content: "OPENING REQUEST" }];
    for (let index = 0; index < 6; index += 1) {
      list.push({ role: "assistant", content: `turn-${index} ${"word ".repeat(20)}` });
      list.push({ role: "user", content: `reply-${index} ${"more ".repeat(20)}` });
    }
    const transcript = renderTranscript(parsePyJson(JSON.stringify(list)), 260);
    const lines = transcript.split("\n");
    expect(lines[0]).toBe('{"user": "OPENING REQUEST"}');
    expect(lines).toContain('{"meta": "earlier turns omitted"}');
    expect(lines.at(-1)).toContain("reply-5");
    expect(transcript).not.toContain("turn-0");
  });

  it("clips an oversized tool_use input instead of dropping the line", () => {
    const messages = parsePyJson(JSON.stringify([
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "x".repeat(3000) } }] },
    ]));
    const lines = renderTranscript(messages).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"assistant_tool_call"');
    expect(lines[1]).toContain(" [truncated]");
  });

  it("finds only a dangerous_tool_use entry in safeguards", () => {
    expect(requestedDangerousToolUse(parsePyJson('"not a list"'))).toBeNull();
    expect(requestedDangerousToolUse(parsePyJson('[{"type":"other"},{"type":"dangerous_tool_use","classifier_context":{"a":1}}]')))
      .toBeInstanceOf(PyObject);
    const found = requestedDangerousToolUse(parsePyJson(
      '[{"type":"dangerous_tool_use","classifier_context":{"a":1}},{"type":"dangerous_tool_use"}]',
    ));
    expect(pyJson(found!.get("classifier_context") as PyValue)).toBe('{"a": 1}');
  });
});
