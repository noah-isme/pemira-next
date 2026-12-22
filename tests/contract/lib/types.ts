export type Vars = Record<string, string | number | undefined>;
export type Dyn<T> = T | ((v: Vars) => T);

export interface MultipartPart {
  name: string;
  value?: string;
  file?: { filename: string; type: string; data: Uint8Array };
}

export interface Step {
  /** Stable unique id; golden file name and deviation `step` key. */
  id: string;
  /** Session label to authenticate as; omitted = anonymous. */
  as?: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Route template exactly as in docs/parity/endpoint-matrix.md (no trailing slash). */
  route: string;
  /** Values for `{param}` in the route; default: same-named var. */
  params?: Record<string, Dyn<string | number>>;
  query?: Dyn<Record<string, string | number>>;
  json?: Dyn<unknown>;
  /** Extra request headers. */
  headers?: Record<string, string>;
  multipart?: Dyn<MultipartPart[]>;
  /** Do not follow redirects; record status + Location. */
  noRedirect?: boolean;
  /** Store a session from this response under the given label. */
  login?: string;
  /** var name -> dotted path into the parsed JSON body (e.g. "data.id"). */
  capture?: Record<string, string>;
  /** Steps whose vars are missing are recorded as skipped (dependency failed). */
  needs?: string[];
  note?: string;
}

export interface RecordedStep {
  id: string;
  as: string | null;
  method: string;
  route: string;
  path: string;
  status: number;
  contentType: string | null;
  location?: string | null;
  envelope: string;
  body: unknown;
}

export interface BrokenEntry {
  id: string;
  method: string;
  route: string;
  status: number;
  body: unknown;
}

export interface SkippedEntry {
  id: string;
  method: string;
  route: string;
  reason: string;
}
