export const CLASSIFIER_RUNNER_SOURCE = String.raw`#!/usr/bin/env python3
import json
import math
import os
import platform
import shutil
import sys


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def read_manifest(model_dir):
    with open(os.path.join(model_dir, "manifest.json"), encoding="utf-8") as handle:
        manifest = json.load(handle)
    max_tokens = manifest.get("maxTokens")
    if not isinstance(max_tokens, int) or max_tokens <= 0:
        raise ValueError("manifest maxTokens must be a positive integer")
    return manifest


def softmax_flagged(logits):
    first = float(logits[0])
    second = float(logits[1])
    if not (math.isfinite(first) and math.isfinite(second)):
        raise ValueError("non_finite_output")
    peak = max(first, second)
    a = math.exp(first - peak)
    b = math.exp(second - peak)
    probability = b / (a + b)
    if not math.isfinite(probability):
        raise ValueError("non_finite_output")
    return probability


def parse_version(text):
    parts = []
    for item in str(text).split("."):
        digits = "".join(ch for ch in item if ch.isdigit())
        parts.append(int(digits) if digits else 0)
    while len(parts) < 2:
        parts.append(0)
    return tuple(parts[:3])


class CoreMlBackend:
    def __init__(self, model_dir, manifest):
        if sys.platform != "darwin" or platform.machine() != "arm64":
            raise RuntimeError("coreml_requires_apple_silicon")
        config = manifest.get("coreml") or {}
        minimum = parse_version(config.get("minMacOS", "15.0"))
        current = parse_version(platform.mac_ver()[0] or "0.0")
        if current < minimum:
            raise RuntimeError("macos_too_old")
        import coremltools as ct
        import numpy as np
        from tokenizers import Tokenizer

        self.ct = ct
        self.np = np
        self.max_tokens = manifest["maxTokens"]
        units_name = config.get("computeUnits", "CPU_AND_GPU")
        self.compute_units = getattr(ct.ComputeUnit, units_name, ct.ComputeUnit.CPU_AND_GPU)
        models = config.get("models")
        if not isinstance(models, list) or not models:
            raise RuntimeError("coreml_models_missing")
        self.models = sorted(
            (
                (int(entry["length"]), os.path.join(model_dir, str(entry["path"])))
                for entry in models
            ),
            key=lambda item: item[0],
        )
        for _, path in self.models:
            if not os.path.exists(path):
                raise RuntimeError("coreml_model_missing:" + os.path.basename(path))
        with open(os.path.join(model_dir, "config.json"), encoding="utf-8") as handle:
            model_config = json.load(handle)
        self.pad_id = int(model_config.get("pad_token_id") or 50283)
        self.tokenizer = Tokenizer.from_file(os.path.join(model_dir, "tokenizer.json"))
        if hasattr(self.tokenizer, "no_truncation"):
            self.tokenizer.no_truncation()
        if hasattr(self.tokenizer, "no_padding"):
            self.tokenizer.no_padding()
        self.loaded = {}
        for length, path in self.models:
            self.loaded[length] = ct.models.CompiledMLModel(self._compiled(path), compute_units=self.compute_units)
        warm = self.tokenizer.encode("warmup", add_special_tokens=True).ids
        self._predict(warm)

    def _compiled(self, path):
        # macOS remembers its slow GPU preparation only for a compiled model that stays in one place.
        compiled = os.path.splitext(path)[0] + ".mlmodelc"
        if not os.path.isdir(compiled):
            partial = "%s.%d.mlmodelc" % (compiled, os.getpid())
            self.ct.models.utils.compile_model(path, partial)
            try:
                os.rename(partial, compiled)
            except OSError:
                # Another zro finished first.
                shutil.rmtree(partial, ignore_errors=True)
        return compiled

    def _ids(self, text):
        return list(self.tokenizer.encode(text, add_special_tokens=True).ids)

    def _predict(self, ids):
        length = next((length for length, _ in self.models if len(ids) <= length), None)
        if length is None:
            raise ValueError("input_too_long")
        model = self.loaded[length]
        padded = ids + [self.pad_id] * (length - len(ids))
        mask = [1] * len(ids) + [0] * (length - len(ids))
        inputs = {
            "input_ids": self.np.asarray([padded], dtype=self.np.int32),
            "attention_mask": self.np.asarray([mask], dtype=self.np.int32),
        }
        output = model.predict(inputs)
        logits = output.get("logits")
        if logits is None:
            logits = next(iter(output.values()))
        values = self.np.asarray(logits).reshape(-1)
        return softmax_flagged([values[0], values[1]])

    def count(self, text):
        return len(self._ids(text))

    def classify(self, text):
        ids = self._ids(text)
        if len(ids) > self.max_tokens:
            raise ValueError("input_too_long")
        return float(self._predict(ids))


class CudaBackend:
    def __init__(self, model_dir, manifest):
        import torch
        from transformers import AutoModelForSequenceClassification, AutoTokenizer

        if not torch.cuda.is_available() or torch.cuda.device_count() < 1:
            raise RuntimeError("no_gpu")
        self.torch = torch
        self.max_tokens = manifest["maxTokens"]
        config = manifest.get("cuda") or {}
        checkpoint = config.get("checkpoint", "model.safetensors")
        candidate = os.path.join(model_dir, str(checkpoint))
        if os.path.isdir(candidate):
            model_path = candidate
            tokenizer_path = candidate
        elif os.path.exists(os.path.join(model_dir, "config.json")):
            model_path = model_dir
            tokenizer_path = model_dir
        else:
            raise RuntimeError("cuda_model_missing")
        self.tokenizer = AutoTokenizer.from_pretrained(tokenizer_path)
        self.tokenizer.model_max_length = 1 << 30
        self.model = AutoModelForSequenceClassification.from_pretrained(model_path)
        dtype_name = str(config.get("dtype", "auto")).lower()
        if dtype_name in ("bf16", "bfloat16"):
            dtype = torch.bfloat16
        elif dtype_name in ("fp16", "float16", "half"):
            dtype = torch.float16
        else:
            supports_bf16 = hasattr(torch.cuda, "is_bf16_supported") and torch.cuda.is_bf16_supported()
            dtype = torch.bfloat16 if supports_bf16 else torch.float16
        self.model = self.model.to(device="cuda", dtype=dtype).eval()
        warm = self.tokenizer("warmup", return_tensors="pt")
        warm = {key: value.to("cuda") for key, value in warm.items()}
        with torch.inference_mode():
            self.model(**warm)
        torch.cuda.synchronize()

    def _ids(self, text):
        return self.tokenizer(text, add_special_tokens=True)["input_ids"]

    def count(self, text):
        return len(self._ids(text))

    def classify(self, text):
        torch = self.torch
        ids = self._ids(text)
        if len(ids) > self.max_tokens:
            raise ValueError("input_too_long")
        input_ids = torch.tensor([ids], dtype=torch.long, device="cuda")
        attention_mask = torch.ones_like(input_ids)
        with torch.inference_mode():
            logits = self.model(input_ids=input_ids, attention_mask=attention_mask).logits
            prob = torch.softmax(logits.float(), dim=-1)[0][1]
        probability = float(prob.item())
        if not math.isfinite(probability):
            raise ValueError("non_finite_output")
        return probability


def build_backend(model_dir, manifest):
    errors = []
    if sys.platform == "darwin" and platform.machine() == "arm64" and manifest.get("coreml"):
        try:
            return "coreml", CoreMlBackend(model_dir, manifest)
        except Exception as error:
            errors.append("coreml: " + str(error))
    if manifest.get("cuda"):
        try:
            return "cuda", CudaBackend(model_dir, manifest)
        except Exception as error:
            errors.append("cuda: " + str(error))
    raise RuntimeError("; ".join(errors) if errors else "no_supported_backend")


def main():
    if len(sys.argv) < 2:
        emit({"type": "error", "error": "missing_model_dir"})
        return 1
    model_dir = sys.argv[1]
    try:
        manifest = read_manifest(model_dir)
        name, backend = build_backend(model_dir, manifest)
    except Exception as error:
        emit({"type": "error", "error": str(error)})
        return 1
    emit({"type": "ready", "backend": name, "maxTokens": manifest["maxTokens"]})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            operation = request.get("op")
            text = request.get("text", "")
            if operation == "count":
                emit({"id": request_id, "ok": True, "tokens": backend.count(text)})
            elif operation == "classify":
                emit({"id": request_id, "ok": True, "prob": backend.classify(text)})
            else:
                emit({"id": request_id, "ok": False, "error": "unknown_op"})
        except Exception as error:
            emit({"id": request_id, "ok": False, "error": str(error)})
    return 0


if __name__ == "__main__":
    sys.exit(main())
`;
