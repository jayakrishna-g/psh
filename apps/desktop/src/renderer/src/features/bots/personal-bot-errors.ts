import { isRuntimeError } from "cairnly-runtime-bindings/api";

export function personalBotErrorKey(error: unknown) {
  if (isRuntimeError(error)) {
    if (error.code === "bots_personal_duplicate") return "personal_duplicate";
    if (error.code === "bots_personal_limit") return "personal_limit";
    if (error.code === "bots_a2a_unsupported") return "personal_unsupported";
    if (error.code === "bots_endpoint_auth") return "personal_auth_required";
    if (error.status === 409) return "account_changed";
    if (error.status === 412) return "sign_in_required";
    if (error.status === 422) return "personal_invalid";
  }
  return "personal_failed";
}
