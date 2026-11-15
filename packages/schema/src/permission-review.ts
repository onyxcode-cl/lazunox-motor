export * as PermissionReview from "./permission-review"

import { Schema } from "effect"

export const Result = Schema.Struct({
  decision: Schema.Literals(["allow", "block", "unavailable"]),
  reason: Schema.String,
}).annotate({ identifier: "Permission.ReviewResult" })
export interface Result extends Schema.Schema.Type<typeof Result> {}
