import { DurableObject } from "cloudflare:workers";
import { DocumentChatEngine } from "../lib/chat/engine";
import { createChatModel } from "../lib/chat/pipeline";
import { CloudflareSqlAdapter } from "../lib/chat/sqlStore";

export class DocumentChatDO extends DurableObject<CloudflareBindings> {
  private readonly engine: DocumentChatEngine;

  constructor(ctx: DurableObjectState, env: CloudflareBindings) {
    super(ctx, env);
    let initialized!: DocumentChatEngine;
    this.ctx.blockConcurrencyWhile(async () => {
      initialized = new DocumentChatEngine({
        sql: new CloudflareSqlAdapter(this.ctx.storage),
        setAlarm: (atMs) => this.ctx.storage.setAlarm(atMs),
        deleteAlarm: () => this.ctx.storage.deleteAlarm(),
        waitUntil: (promise) => this.ctx.waitUntil(promise),
        createModel: () => createChatModel(this.env),
      });
    });
    this.engine = initialized;
  }

  getHistory(before?: number) {
    return this.engine.getHistory(before);
  }

  cancelActiveTurn(reason?: string) {
    return this.engine.cancelActiveTurn(reason);
  }

  destroy() {
    return this.engine.destroy();
  }

  override fetch(request: Request) {
    return this.engine.handleStreamRequest(request);
  }

  override alarm() {
    return this.engine.onAlarm();
  }
}
