import {
  BedrockAgentClient,
  ListIngestionJobsCommand,
  ListKnowledgeBaseDocumentsCommand,
  StartIngestionJobCommand,
  type IngestionJobSummary,
} from "@aws-sdk/client-bedrock-agent";

export interface IngestionStats {
  scanned: number | null;
  indexed: number | null;
  deleted: number | null;
  failed: number | null;
}

export interface IngestionJob {
  id: string;
  status: string;
  startedAt?: string;
  updatedAt?: string;
  stats: IngestionStats;
}

export interface KnowledgeBase {
  startIngestion(): Promise<{ id: string; status: string }>;
  latestIngestion(): Promise<IngestionJob | null>;
  /** S3 の URI から、KB での文書の状態への対応。 */
  documentStatuses(): Promise<Map<string, string>>;
}

const MAX_LISTED_DOCUMENTS = 1000;

type JobLike = Partial<
  Pick<IngestionJobSummary, "ingestionJobId" | "status" | "startedAt" | "updatedAt">
> & {
  statistics?: Partial<NonNullable<IngestionJobSummary["statistics"]>>;
};

export function toIngestionJob(summary: JobLike): IngestionJob {
  const s = summary.statistics;
  // 件数の欠けは「不明」として残し、0 件と取り違えないようにする。
  const n = (value: number | undefined) => (typeof value === "number" ? value : null);
  const newDocs = n(s?.numberOfNewDocumentsIndexed);
  const modified = n(s?.numberOfModifiedDocumentsIndexed);
  return {
    id: summary.ingestionJobId ?? "",
    status: summary.status ?? "UNKNOWN",
    ...(summary.startedAt ? { startedAt: summary.startedAt.toISOString() } : {}),
    ...(summary.updatedAt ? { updatedAt: summary.updatedAt.toISOString() } : {}),
    stats: {
      scanned: n(s?.numberOfDocumentsScanned),
      indexed: newDocs === null || modified === null ? null : newDocs + modified,
      deleted: n(s?.numberOfDocumentsDeleted),
      failed: n(s?.numberOfDocumentsFailed),
    },
  };
}

export class BedrockKnowledgeBase implements KnowledgeBase {
  constructor(
    private readonly client: BedrockAgentClient,
    private readonly knowledgeBaseId: string,
    private readonly dataSourceId: string,
  ) {}

  async startIngestion() {
    const { ingestionJob } = await this.client.send(
      new StartIngestionJobCommand({
        knowledgeBaseId: this.knowledgeBaseId,
        dataSourceId: this.dataSourceId,
      }),
    );
    return { id: ingestionJob?.ingestionJobId ?? "", status: ingestionJob?.status ?? "UNKNOWN" };
  }

  async latestIngestion() {
    const { ingestionJobSummaries } = await this.client.send(
      new ListIngestionJobsCommand({
        knowledgeBaseId: this.knowledgeBaseId,
        dataSourceId: this.dataSourceId,
        sortBy: { attribute: "STARTED_AT", order: "DESCENDING" },
        maxResults: 1,
      }),
    );
    const latest = ingestionJobSummaries?.[0];
    return latest ? toIngestionJob(latest) : null;
  }

  async documentStatuses() {
    const statuses = new Map<string, string>();
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListKnowledgeBaseDocumentsCommand({
          knowledgeBaseId: this.knowledgeBaseId,
          dataSourceId: this.dataSourceId,
          nextToken: token,
        }),
      );
      for (const doc of page.documentDetails ?? []) {
        const uri = doc.identifier?.s3?.uri;
        if (uri && doc.status) statuses.set(uri, doc.status);
      }
      token = page.nextToken;
    } while (token && statuses.size < MAX_LISTED_DOCUMENTS);
    return statuses;
  }
}
