import type {
  ThreadMetadata,
  ThreadStatusProjection,
  ThreadSummary,
} from "./rollout.ts"
export type ProjectedThreadRow = Readonly<{
  thread_id: string
  metadata_json: string
  seq: number
  title: string
  status_json: string
}>

export function projectedThreadSummary(row: ProjectedThreadRow): ThreadSummary {
  const value: unknown = JSON.parse(row.metadata_json)
  if (
    typeof value !== "object" ||
    value === null ||
    !("id" in value) ||
    value.id !== row.thread_id
  ) {
    throw new Error(`Thread ${row.thread_id} has invalid projected metadata.`)
  }
  return {
    ...(value as ThreadMetadata),
    ...(JSON.parse(row.status_json) as ThreadStatusProjection),
    seq: row.seq,
  }
}
