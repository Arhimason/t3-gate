import { ApiError } from "../../shared/errors.mjs";
export { ApiError };

export function permanent(e) {
  return e instanceof ApiError && e.status >= 400 && e.status < 500 &&
    e.status !== 408 && !(e.service === "Telegram" && e.status === 429);
}
