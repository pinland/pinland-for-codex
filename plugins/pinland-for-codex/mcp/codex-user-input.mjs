export const USER_INPUT_METHOD = "item/tool/requestUserInput";

const safeText = (value, limit) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= limit;
const badKeys = new Set(["__proto__", "prototype", "constructor"]);

export function normalizeCodexQuestion(request, sessionID) {
  const params = request?.params;
  const validID = safeText(request?.id, 200) || Number.isSafeInteger(request?.id);
  if (request?.method !== USER_INPUT_METHOD || !validID
      || params?.threadId !== sessionID || !safeText(params?.turnId, 200)
      || !Array.isArray(params.questions) || params.questions.length < 1 || params.questions.length > 3) return null;

  const questions = [];
  for (const question of params.questions) {
    if (!safeText(question?.id, 200) || badKeys.has(question.id) || !safeText(question.question, 2000)
        || typeof question.header !== "string" || question.header.length > 100 || question.isSecret === true
        || (question.isSecret !== undefined && typeof question.isSecret !== "boolean")
        || (question.isOther !== undefined && typeof question.isOther !== "boolean")) return null;

    const options = question.options ?? [];
    if (!Array.isArray(options) || options.length > 8
        || options.some(option => !safeText(option?.label, 300)
          || typeof option.description !== "string" || option.description.length > 2000)
        || new Set(options.map(option => option.label)).size !== options.length) return null;
    questions.push({
      id: question.id, question: question.question, header: question.header,
      options: options.map(({ label, description }) => ({ label, description })),
      multiSelect: false, isOther: options.length === 0 || question.isOther === true, isSecret: false
    });
  }
  if (new Set(questions.map(question => question.id)).size !== questions.length
      || Buffer.byteLength(JSON.stringify(questions)) > 24000) return null;
  return { requestID: request.id, turnID: params.turnId, input: { questions } };
}

export function codexQuestionAnswer(question, values) {
  if (!values || typeof values !== "object" || Array.isArray(values)
      || Object.keys(values).length !== question.input.questions.length) return null;
  const pairs = [];
  for (const field of question.input.questions) {
    if (!Object.hasOwn(values, field.id) || !safeText(values[field.id], 4000)
        || (!field.isOther && !field.options.some(option => option.label === values[field.id]))) return null;
    pairs.push([field.id, { answers: [values[field.id]] }]);
  }
  return { answers: Object.fromEntries(pairs) };
}
