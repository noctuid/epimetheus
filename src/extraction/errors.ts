/** Shared extraction errors. */

/** Thrown for an invalid extractor memory record. */
export class MemoryValidationError extends Error {
  readonly path?: string;

  constructor(message: string, path?: string) {
    super(path ? `${path}: ${message}` : message);
    this.name = "MemoryValidationError";
    this.path = path;
  }
}
