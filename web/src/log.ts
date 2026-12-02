export interface LogRecord {
  level: "info" | "warn" | "error";
  msg: string;
  route?: string;
  requestId?: string;
  session?: string;
  status?: number;
  durationMs?: number;
  inputChars?: number;
  outputChars?: number;
  errorType?: string;
  attempts?: number;
}

export type Logger = (record: LogRecord) => void;

export const jsonLogger: Logger = (record) => {
  process.stdout.write(JSON.stringify({ time: new Date().toISOString(), ...record }) + "\n");
};
