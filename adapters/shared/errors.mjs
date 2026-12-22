export class ApiError extends Error {
  constructor(service, status, retry = 0) {
    super(service + " HTTP " + status);
    Object.assign(this, { service, status, retry });
  }
}
