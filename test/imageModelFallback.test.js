const test = require("node:test");
const assert = require("node:assert/strict");

process.env.OPENAI_IMAGE_5XX_WAIT_MS = "1";
const ai = require("../azureOpenai");

const A = "gpt-image-2.5-sunburst";
const B = "gpt-image-2.6-sunburst";

function failure(status, body = {}) {
  const error = new Error(body.message || `failed (${status})`);
  error.status = status;
  if (body.code) error.code = body.code;
  if (body.param) error.param = body.param;
  return error;
}

function withEnv(values, fn) {
  const before = {};
  for (const key of Object.keys(values)) {
    before[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(values)) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
}

test.beforeEach(() => ai.resetImageModelBench());

test("the default list is 2.5 first with 2.6 standing by", () => {
  withEnv({ OPENAI_IMAGE_MODELS: undefined, OPENAI_IMAGE_MODEL: undefined }, () => {
    assert.deepEqual(ai.imageModels(), [A, B]);
    assert.equal(ai.imageModel(), A);
  });
});

test("OPENAI_IMAGE_MODELS is the whole list in order, trimmed and without repeats", () => {
  withEnv({ OPENAI_IMAGE_MODELS: ` ${B} , ${A},${B},, `, OPENAI_IMAGE_MODEL: "ignored" }, () => {
    assert.deepEqual(ai.imageModels(), [B, A]);
  });
});

test("the older single OPENAI_IMAGE_MODEL names the first choice and keeps the defaults behind it", () => {
  withEnv({ OPENAI_IMAGE_MODELS: undefined, OPENAI_IMAGE_MODEL: B }, () => {
    assert.deepEqual(ai.imageModels(), [B, A]);
  });
  withEnv({ OPENAI_IMAGE_MODELS: undefined, OPENAI_IMAGE_MODEL: "gpt-image-2.5-flare" }, () => {
    assert.deepEqual(ai.imageModels(), ["gpt-image-2.5-flare", A, B]);
  });
});

test("a model that cannot be called is 'gone'", () => {
  // What direct OpenAI answers today for an unknown image model.
  assert.equal(ai.imageFailureKind(failure(400, { code: "invalid_value", param: "model", message: "The model 'x' does not exist." })), "gone");
  assert.equal(ai.imageFailureKind(failure(404, { code: "model_not_found", message: "The model 'x' does not exist" })), "gone");
  assert.equal(ai.imageFailureKind(failure(404)), "gone");
  assert.equal(ai.imageFailureKind(failure(400, { message: "The model `x` has been deprecated, learn more here" })), "gone");
  assert.equal(ai.imageFailureKind(failure(410, { message: "The model x is no longer available." })), "gone");
  assert.equal(ai.imageFailureKind(failure(403, { message: "Project does not have access to model x" })), "gone");
  // The SDK keeps the body under .error
  const sdk = new Error("400 The model 'x' does not exist.");
  sdk.status = 400;
  sdk.error = { code: "invalid_value", param: "model" };
  assert.equal(ai.imageFailureKind(sdk), "gone");
});

test("a 5xx is 'down'", () => {
  assert.equal(ai.imageFailureKind(failure(500)), "down");
  assert.equal(ai.imageFailureKind(failure(503, { message: "The server is overloaded" })), "down");
});

test("failures the other model would answer the same way never fall over", () => {
  assert.equal(ai.imageFailureKind(failure(400, { code: "moderation_blocked", message: "Your request was rejected by the safety system." })), "");
  assert.equal(ai.imageFailureKind(failure(400, { code: "content_policy_violation" })), "");
  assert.equal(ai.imageFailureKind(failure(400, { code: "invalid_value", param: "size", message: "Invalid value: '9x9'." })), "");
  assert.equal(
    ai.imageFailureKind(failure(400, { code: "invalid_input_fidelity_model", param: "input_fidelity", message: "The model 'x' does not support the 'input_fidelity' parameter." })),
    ""
  );
  assert.equal(ai.imageFailureKind(failure(401, { code: "invalid_api_key" })), "");
  assert.equal(ai.imageFailureKind(failure(429, { code: "rate_limit_exceeded" })), "");
  assert.equal(ai.imageFailureKind(failure(429, { code: "insufficient_quota" })), "");
  assert.equal(ai.imageFailureKind(new Error("fetch failed")), "");
  assert.equal(ai.imageFailureKind(new Error("Image edit returned no image data.")), "");
});

test("the first model draws the image when it answers, and the log says so", async () => {
  const log = [];
  const asked = [];
  const out = await ai.withImageModelFallback({
    models: [A, B],
    onLog: (line) => log.push(line),
    run: async (model) => {
      asked.push(model);
      return `by ${model}`;
    }
  });
  assert.equal(out, `by ${A}`);
  assert.deepEqual(asked, [A]);
  assert.deepEqual(log, [`image drawn by ${A}`]);
});

test("a gone model hands the request to the next one, logged, and is not asked again for a while", async () => {
  const log = [];
  const asked = [];
  const used = [];
  const run = async (model) => {
    asked.push(model);
    if (model === A) throw failure(400, { code: "invalid_value", param: "model", message: `The model '${A}' does not exist.` });
    return "image";
  };
  const first = await ai.withImageModelFallback({ models: [A, B], run, onLog: (line) => log.push(line), onModel: (model, info) => used.push([model, info.fallback]) });
  assert.equal(first, "image");
  assert.deepEqual(asked, [A, B]);
  assert.match(log[0], new RegExp(`image model ${A.replace(/\./g, "\\.")} is gone .*; using ${B.replace(/\./g, "\\.")}`));
  assert.match(log[1], new RegExp(`image drawn by ${B.replace(/\./g, "\\.")} \\(stand-by`));
  assert.deepEqual(used, [[B, true]]);

  // Second image of the same build: straight to the stand-by.
  await ai.withImageModelFallback({ models: [A, B], run });
  assert.deepEqual(asked, [A, B, B]);
  withEnv({ OPENAI_IMAGE_MODELS: `${A},${B}` }, () => assert.equal(ai.imageModel(), B));
});

test("a persistent 5xx hands the request to the next model", async () => {
  const asked = [];
  const out = await ai.withImageModelFallback({
    models: [A, B],
    run: async (model) => {
      asked.push(model);
      if (model === A) throw failure(503);
      return "image";
    }
  });
  assert.equal(out, "image");
  assert.deepEqual(asked, [A, B]);
});

test("a refused prompt, a bad request and a rate limit are thrown as they are - no second model, no second charge", async () => {
  for (const error of [
    failure(400, { code: "moderation_blocked", message: "rejected by the safety system" }),
    failure(400, { code: "invalid_value", param: "size" }),
    failure(429, { code: "rate_limit_exceeded" }),
    new Error("Image edit transport failure after 3 retries: fetch failed")
  ]) {
    const asked = [];
    await assert.rejects(
      ai.withImageModelFallback({
        models: [A, B],
        run: async (model) => {
          asked.push(model);
          throw error;
        }
      }),
      (thrown) => thrown === error
    );
    assert.deepEqual(asked, [A]);
  }
});

test("when every model is gone the last failure is thrown, and the next call asks them all again", async () => {
  const asked = [];
  const run = async (model) => {
    asked.push(model);
    throw failure(404, { code: "model_not_found", message: `The model '${model}' does not exist` });
  };
  await assert.rejects(ai.withImageModelFallback({ models: [A, B], run }), /gpt-image-2\.6-sunburst/);
  await assert.rejects(ai.withImageModelFallback({ models: [A, B], run }));
  assert.deepEqual(asked, [A, B, A, B]);
});

/* The real edit path against a fake provider: the wire request carries the
   model, and the provider's own "unknown model" answer moves it on. */
test("editImage falls over on the provider's unknown-model answer and after two 5xx, sending the model each time", async () => {
  const realFetch = globalThis.fetch;
  const realKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "test-key";
  const png = Buffer.from("fake-png").toString("base64");
  const answer = (status, body) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body });
  const seen = [];
  let mode = "gone";
  globalThis.fetch = async (url, init) => {
    const model = init.body.get("model");
    seen.push(model);
    assert.equal(url, "https://api.openai.com/v1/images/edits");
    if (model === A) {
      return mode === "gone"
        ? answer(400, { error: { message: `The model '${A}' does not exist.`, type: "image_generation_user_error", param: "model", code: "invalid_value" } })
        : answer(503, { error: { message: "The server is overloaded" } });
    }
    return answer(200, { data: [{ b64_json: png }] });
  };
  try {
    await withEnv({ OPENAI_IMAGE_MODELS: `${A},${B}` }, async () => {
      const log = [];
      const image = { buffer: Buffer.from("x"), mimeType: "image/png", name: "front.png" };
      const first = await ai.editImage({ images: [image], prompt: "p", onLog: (line) => log.push(line) });
      assert.equal(first.toString(), "fake-png");
      assert.deepEqual(seen, [A, B]);
      assert.equal(log.length, 2);

      ai.resetImageModelBench();
      seen.length = 0;
      mode = "down";
      const second = await ai.editImage({ images: [image], prompt: "p" });
      assert.equal(second.toString(), "fake-png");
      // One retry on the same model, then the stand-by.
      assert.deepEqual(seen, [A, A, B]);
    });
  } finally {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = realKey;
  }
});
