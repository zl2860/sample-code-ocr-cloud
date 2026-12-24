// Model scores are estimates, not calibrated probabilities of correctness.
export const HANDWRITING_THRESHOLD = 0.95;
export const HANDWRITING_MARGIN = 0.2;
export function normalizeHandwriting(value) {
  if (!value || !Array.isArray(value.candidates) || value.candidates.length > 2)
    throw new Error("识别返回的候选格式无效");
  const seen = new Set();
  const candidates = value.candidates
    .map((item) => {
      if (
        typeof item?.text !== "string" ||
        !item.text.trim() ||
        item.text.length > 120 ||
        /[\r\n\x00-\x1f]/.test(item.text) ||
        typeof item.confidence !== "number" ||
        !Number.isFinite(item.confidence) ||
        item.confidence < 0 ||
        item.confidence > 1
      )
        throw new Error("候选编号或置信度无效");
      const text = item.text.trim(),
        key = text.normalize("NFKC").toUpperCase();
      if (seen.has(key)) throw new Error("候选编号重复");
      seen.add(key);
      return { text, confidence: item.confidence };
    })
    .sort((a, b) => b.confidence - a.confidence);
  if (candidates.reduce((sum, item) => sum + item.confidence, 0) > 1.00001)
    throw new Error("候选置信度总和不能超过 100%");
  const high =
    !!candidates.length &&
    candidates[0].confidence >= HANDWRITING_THRESHOLD &&
    candidates[0].confidence - (candidates[1]?.confidence || 0) >=
      HANDWRITING_MARGIN;
  return {
    candidates,
    status: !candidates.length ? "unreadable" : high ? "assigned" : "review",
    scoreKind: "model-estimate",
    threshold: HANDWRITING_THRESHOLD,
  };
}
export function visibleCandidates(recognition) {
  return (recognition?.candidates || []).slice(
    0,
    recognition?.status === "assigned" ? 1 : 2,
  );
}
export function recognitionLabel(recognition) {
  if (!recognition) return "";
  return (
    visibleCandidates(recognition)
      .map(
        (item, i) =>
          `Top ${i + 1}: ${item.text} (${(item.confidence * 100).toFixed(1)}%)`,
      )
      .join(" / ") || "无法辨认，待人工核对"
  );
}
// A bounded queue can resume from only records without persisted results.
export async function processBoxImages(
  samples,
  process,
  { concurrency = 3, cancelled = () => false, progress = () => {} } = {},
) {
  const pending = samples.filter(
    (s) => s.image && s.source === "photo" && s.code === null && !s.recognition,
  );
  let cursor = 0,
    done = 0;
  const failures = [];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
      while (!cancelled()) {
        const sample = pending[cursor++];
        if (!sample) return;
        try {
          await process(sample);
        } catch (error) {
          failures.push({ sampleId: sample.id, message: error.message });
        }
        progress({
          done: ++done,
          total: pending.length,
          failures: [...failures],
        });
      }
    }),
  );
  return { done, total: pending.length, failures };
}
