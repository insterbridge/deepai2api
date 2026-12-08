/**
 * DeepAI's `premier` flag means a frontier model metered in Theos, not a
 * Pro-subscription gate. The catalog's `theosPerRequest` price is the source of
 * truth for whether a model spends Theos.
 */
export function modelAccessLabel(model) {
  if (model.theosPerRequest === "0") return "Unmetered (0 Theos)";
  if (model.theosPerRequest) return `Frontier (~${model.theosPerRequest} Theos/req)`;
  return model.premier ? "Frontier" : "Unmetered";
}
