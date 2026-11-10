/** Error of a live viewer or frozen report read. Status 0 means the host could not be reached. */
export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'ApiError'
  }
}
