import { Inject, Injectable } from "@nestjs/common";
import {
  buildKeysetPage,
  clampLimit,
  decodeCursor,
  InvalidCursorError,
  Prisma,
  setTenantContext,
  setUserContext,
  type CursorValues,
  type KeysetPage,
  type PrismaClient,
} from "@cadeau/database";
import type {
  AttachmentRecord,
  MentionableOrderView,
  MessageRecord,
  MessageThreadView,
  Participant,
  SenderKind,
  ThreadStatus,
} from "../domain/message.entity";
import type {
  CreateAttachmentInput,
  CreateMessageInput,
  CreateThreadInput,
  ListQuery,
  MessagingRepositoryPort,
  VendorWarehouseView,
  WriteActor,
} from "../domain/messaging-repository.port";
import type { MentionSearch } from "../domain/mention-rules";
import { ThreadAlreadyExistsError } from "../domain/messaging.errors";
import { MESSAGING_PRISMA_CLIENT } from "./prisma-client.provider";

type Tx = Prisma.TransactionClient;

/**
 * A cursor's two halves: `p` is the ordering value and `t` the tiebreak id.
 * For the thread list `p` is `lastMessageAt`, and the empty string stands for
 * a thread that has no messages yet — those sort last, after every dated one.
 */
interface DecodedCursor {
  readonly p: string;
  readonly t: string;
}

const THREAD_SELECT = {
  id: true,
  warehouseId: true,
  vendorMemberId: true,
  status: true,
  lastMessageAt: true,
  lastMessagePreview: true,
  createdAt: true,
  warehouse: { select: { name: true } },
} as const;

type ThreadRow = Prisma.MessageThreadGetPayload<{ select: typeof THREAD_SELECT }>;

const ATTACHMENT_SELECT = {
  id: true,
  storageKey: true,
  mimeType: true,
  sizeBytes: true,
  width: true,
  height: true,
} as const;

const ORDER_REF_SELECT = {
  orderId: true,
  orderNumber: true,
  // Joined rather than snapshotted: a status shown next to a mention has to be
  // the order's status now, not what it was when the message was typed.
  order: { select: { status: true } },
} as const;

const MESSAGE_SELECT = {
  id: true,
  threadId: true,
  senderProfileId: true,
  senderKind: true,
  body: true,
  deletedAt: true,
  createdAt: true,
  sender: { select: { fullName: true } },
  attachments: { select: ATTACHMENT_SELECT, orderBy: { createdAt: "asc" } },
  orderRefs: { select: ORDER_REF_SELECT, orderBy: { createdAt: "asc" } },
} as const;

type MessageRow = Prisma.MessageGetPayload<{ select: typeof MESSAGE_SELECT }>;

/**
 * Prisma-backed messaging repository (EPIC-17).
 *
 * Every method runs inside a tenant transaction, so the `message_threads` RLS
 * policy applies to it: a vendor's query is narrowed to their own warehouse by
 * the database even when this code does not say so. The service's own checks
 * sit on top of that, to turn "no rows" into an honest 404.
 *
 * `warehouses`, `company_members` and `profiles` are read directly here rather
 * than through their owning modules — the same sibling-table idiom
 * `ReviewsRepository` uses for `orders`.
 */
@Injectable()
export class MessagingRepository implements MessagingRepositoryPort {
  constructor(@Inject(MESSAGING_PRISMA_CLIENT) private readonly prisma: PrismaClient) {}

  async findParticipant(companyId: string, userId: string): Promise<Participant | null> {
    const row = await this.tenantTx(companyId, (tx) =>
      tx.companyMember.findFirst({
        where: { companyId, userId, status: "active" },
        select: { id: true, warehouseId: true },
      }),
    );
    return row === null ? null : { memberId: row.id, warehouseId: row.warehouseId };
  }

  async listVendorWarehouses(companyId: string): Promise<readonly VendorWarehouseView[]> {
    const rows = await this.tenantTx(companyId, (tx) =>
      tx.companyMember.findMany({
        // A vendor membership is exactly one with a warehouse scope; the role
        // string is not the source of truth (see `participation.ts`).
        where: { companyId, status: "active", warehouseId: { not: null } },
        select: {
          id: true,
          warehouseId: true,
          warehouse: { select: { name: true } },
          messageThread: { select: { id: true } },
        },
        orderBy: { warehouse: { name: "asc" } },
      }),
    );

    return rows.flatMap((row): VendorWarehouseView[] => {
      // Narrowing only: the `warehouseId: { not: null }` filter above already
      // guarantees both, but Prisma types them as nullable.
      if (row.warehouseId === null || row.warehouse === null) return [];
      return [
        {
          warehouseId: row.warehouseId,
          warehouseName: row.warehouse.name,
          vendorMemberId: row.id,
          threadId: row.messageThread?.id ?? null,
        },
      ];
    });
  }

  async listThreads(
    companyId: string,
    viewerProfileId: string,
    query: ListQuery,
  ): Promise<KeysetPage<MessageThreadView>> {
    const limit = clampLimit(query.limit);
    const cursor = this.decode(query.cursor);

    const where: Prisma.MessageThreadWhereInput = { companyId };
    if (cursor !== null) {
      where.AND = [{ OR: this.afterCursor(cursor) }];
    }

    const { rows, unread } = await this.tenantTx(companyId, async (tx) => {
      const found = await tx.messageThread.findMany({
        where,
        // Nulls last: a thread nobody has written in yet belongs at the bottom
        // of the list, not above every active conversation.
        orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
        take: limit + 1,
        select: THREAD_SELECT,
      });
      return { rows: found, unread: await this.unreadCounts(tx, viewerProfileId, found) };
    });

    const views = rows.map((row) => this.toThreadView(row, unread.get(row.id) ?? 0));
    return buildKeysetPage(
      views,
      limit,
      (view): CursorValues => ({ p: view.lastMessageAt ?? "", t: view.id }),
    );
  }

  async findThreadById(
    companyId: string,
    viewerProfileId: string,
    threadId: string,
  ): Promise<MessageThreadView | null> {
    return this.findOneThread(companyId, viewerProfileId, { id: threadId, companyId });
  }

  async findThreadByWarehouse(
    companyId: string,
    viewerProfileId: string,
    warehouseId: string,
  ): Promise<MessageThreadView | null> {
    return this.findOneThread(companyId, viewerProfileId, { warehouseId, companyId });
  }

  async createThread(actor: WriteActor, input: CreateThreadInput): Promise<MessageThreadView> {
    return this.tenantTx(actor.companyId, async (tx) => {
      try {
        const row = await tx.messageThread.create({
          data: {
            companyId: actor.companyId,
            warehouseId: input.warehouseId,
            vendorMemberId: input.vendorMemberId,
            createdBy: actor.actorId,
            updatedBy: actor.actorId,
          } satisfies Prisma.MessageThreadUncheckedCreateInput,
          select: THREAD_SELECT,
        });
        // A brand-new thread has no messages, so nothing can be unread in it.
        return this.toThreadView(row, 0);
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
          throw new ThreadAlreadyExistsError(input.warehouseId);
        }
        throw error;
      }
    });
  }

  async listMessages(
    companyId: string,
    threadId: string,
    query: ListQuery,
  ): Promise<KeysetPage<MessageRecord>> {
    const limit = clampLimit(query.limit);
    const cursor = this.decode(query.cursor);

    const where: Prisma.MessageWhereInput = { companyId, threadId };
    if (cursor !== null) {
      where.AND = [
        {
          OR: [
            { createdAt: { lt: new Date(cursor.p) } },
            { AND: [{ createdAt: new Date(cursor.p) }, { id: { lt: cursor.t } }] },
          ],
        },
      ];
    }

    const rows = await this.tenantTx(companyId, (tx) =>
      tx.message.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
        select: MESSAGE_SELECT,
      }),
    );

    const views = rows.map((row) => this.toMessageRecord(row));
    return buildKeysetPage(
      views,
      limit,
      (view): CursorValues => ({ p: view.createdAt, t: view.id }),
    );
  }

  async createMessage(actor: WriteActor, input: CreateMessageInput): Promise<MessageRecord> {
    return this.tenantTx(actor.companyId, async (tx) => {
      const created = await tx.message.create({
        data: {
          companyId: actor.companyId,
          threadId: input.threadId,
          senderProfileId: actor.actorId,
          senderKind: input.senderKind,
          body: input.body,
        } satisfies Prisma.MessageUncheckedCreateInput,
        select: { id: true },
      });

      // Claim the uploads in the same transaction as the insert, so a message
      // is never briefly visible without the images it was sent with. The
      // `messageId: null` guard makes the claim idempotent and keeps a replayed
      // request from moving an attachment off the message that already owns it.
      if (input.attachmentIds.length > 0) {
        await tx.messageAttachment.updateMany({
          where: {
            id: { in: [...input.attachmentIds] },
            companyId: actor.companyId,
            uploadedBy: actor.actorId,
            messageId: null,
          },
          data: { messageId: created.id },
        });
      }

      // Same transaction as the insert, for the same reason as attachments: a
      // message must never be briefly visible without the orders it points at.
      if (input.orderRefs.length > 0) {
        await tx.messageOrderRef.createMany({
          data: input.orderRefs.map((ref) => ({
            companyId: actor.companyId,
            messageId: created.id,
            orderId: ref.orderId,
            orderNumber: ref.orderNumber,
          })),
          // The service already de-duplicates; this makes a retry harmless
          // rather than a unique-constraint failure.
          skipDuplicates: true,
        });
      }

      const row = await tx.message.findUniqueOrThrow({
        where: { id: created.id },
        select: MESSAGE_SELECT,
      });

      // Same transaction again: the thread list reads these two columns
      // instead of the newest message, so they must never lag behind a message
      // that is already visible.
      await tx.messageThread.update({
        where: { id: input.threadId },
        data: {
          lastMessageAt: row.createdAt,
          lastMessagePreview: input.preview,
          updatedBy: actor.actorId,
        },
      });

      return this.toMessageRecord(row);
    });
  }

  async markRead(actor: WriteActor, threadId: string): Promise<{ lastReadAt: string }> {
    const now = new Date();
    const row = await this.tenantTx(actor.companyId, (tx) =>
      this.asReader(tx, actor.actorId, () =>
        tx.messageRead.upsert({
          where: { threadId_profileId: { threadId, profileId: actor.actorId } },
          create: {
            companyId: actor.companyId,
            threadId,
            profileId: actor.actorId,
            lastReadAt: now,
          },
          update: { lastReadAt: now },
          select: { lastReadAt: true },
        }),
      ),
    );
    return { lastReadAt: row.lastReadAt.toISOString() };
  }

  /**
   * Runs `fn` with `app.user_id` bound to `userId`, then unbinds it.
   *
   * `message_reads` is RLS-scoped to your OWN cursor
   * (`profile_id = app.current_user_id()`): in a tenant-only transaction a
   * write is refused ("new row violates row-level security policy" — the
   * 2026-11-28 production 500s on POST /threads/:id/read) and a read sees no
   * rows, so every thread counted as fully unread. The binding is dropped
   * again straight after, because the rest of a thread read may join
   * `profiles`, whose RLS hides other members once a user is bound.
   */
  private async asReader<T>(tx: Tx, userId: string, fn: () => Promise<T>): Promise<T> {
    await setUserContext(tx, userId);
    try {
      return await fn();
    } finally {
      // `app.current_user_id()` maps '' to NULL, i.e. unbound again.
      await tx.$queryRaw`SELECT set_config('app.user_id', '', true)`;
    }
  }

  // ---- attachments (M17.3) ---------------------------------------------------

  async createAttachment(
    actor: WriteActor,
    input: CreateAttachmentInput,
  ): Promise<AttachmentRecord> {
    return this.tenantTx(actor.companyId, (tx) =>
      tx.messageAttachment.create({
        data: {
          id: input.id,
          companyId: actor.companyId,
          uploadedBy: actor.actorId,
          storageKey: input.storageKey,
          mimeType: input.mimeType,
          sizeBytes: input.sizeBytes,
          width: input.width,
          height: input.height,
        } satisfies Prisma.MessageAttachmentUncheckedCreateInput,
        select: ATTACHMENT_SELECT,
      }),
    );
  }

  async findUnclaimedAttachments(
    actor: WriteActor,
    ids: readonly string[],
  ): Promise<readonly AttachmentRecord[]> {
    if (ids.length === 0) return [];
    return this.tenantTx(actor.companyId, (tx) =>
      tx.messageAttachment.findMany({
        where: {
          id: { in: [...ids] },
          companyId: actor.companyId,
          // Your own, and not already on a message. An attachment id is the
          // only thing between an upload and a message, so neither guard can
          // be dropped.
          uploadedBy: actor.actorId,
          messageId: null,
        },
        select: ATTACHMENT_SELECT,
      }),
    );
  }

  async findOrphanedAttachments(cutoff: Date, limit: number): Promise<readonly AttachmentRecord[]> {
    // Deliberately not tenant-scoped: the sweeper runs as a background job for
    // the whole deployment, not on behalf of any one company, so it uses the
    // client directly rather than `tenantTx`.
    return this.prisma.messageAttachment.findMany({
      where: { messageId: null, createdAt: { lt: cutoff } },
      select: ATTACHMENT_SELECT,
      take: limit,
      orderBy: { createdAt: "asc" },
    });
  }

  async deleteAttachments(ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const result = await this.prisma.messageAttachment.deleteMany({
      where: { id: { in: [...ids] }, messageId: null },
    });
    return result.count;
  }

  // ---- order mentions (M17.4) ------------------------------------------------

  async searchMentionableOrders(
    companyId: string,
    warehouseId: string,
    search: MentionSearch,
    limit: number,
    allowCustomerSearch: boolean,
  ): Promise<readonly MentionableOrderView[]> {
    // The scope, and the only thing that decides it: an order is mentionable
    // in this thread exactly when this warehouse has a group in it.
    const where: Prisma.OrderWhereInput = {
      companyId,
      vendorGroups: { some: { warehouseId, companyId } },
    };

    if (search.kind === "number") {
      // `orderNumber` is a bigint, so a query that cannot be one matches
      // nothing rather than throwing on the cast.
      const asNumber = this.toOrderNumber(search.orderNumber);
      if (asNumber === null) return [];
      where.orderNumber = asNumber;
    } else if (search.kind === "text") {
      // Customer names are not a vendor's to search. They already reach these
      // orders, but their view of one is their own items and its number — not
      // who bought it — and a name search would let them recover that by
      // probing. Staff searching their own company's customers is ordinary.
      if (!allowCustomerSearch) return [];
      where.customer = { name: { contains: search.text, mode: "insensitive" } };
    }

    const rows = await this.tenantTx(companyId, (tx) =>
      tx.order.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit,
        select: { id: true, orderNumber: true, status: true, createdAt: true },
      }),
    );

    return rows.map((row) => ({
      orderId: row.id,
      orderNumber: row.orderNumber.toString(),
      status: row.status,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async findMentionableOrdersByIds(
    companyId: string,
    warehouseId: string,
    orderIds: readonly string[],
  ): Promise<readonly MentionableOrderView[]> {
    if (orderIds.length === 0) return [];
    const rows = await this.tenantTx(companyId, (tx) =>
      tx.order.findMany({
        where: {
          id: { in: [...orderIds] },
          companyId,
          vendorGroups: { some: { warehouseId, companyId } },
        },
        select: { id: true, orderNumber: true, status: true, createdAt: true },
      }),
    );

    return rows.map((row) => ({
      orderId: row.id,
      orderNumber: row.orderNumber.toString(),
      status: row.status,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  // ---- internals -------------------------------------------------------------

  /**
   * A typed order number, or `null` when the text cannot be one.
   *
   * `orderNumber` is a bigint column, so handing Prisma a value it cannot cast
   * raises instead of simply not matching — and a search box must never turn a
   * stray keystroke into a 500.
   */
  private toOrderNumber(raw: string): bigint | null {
    try {
      const value = BigInt(raw);
      return value < 0n ? null : value;
    } catch {
      return null;
    }
  }

  private async findOneThread(
    companyId: string,
    viewerProfileId: string,
    where: Prisma.MessageThreadWhereInput,
  ): Promise<MessageThreadView | null> {
    const result = await this.tenantTx(companyId, async (tx) => {
      const row = await tx.messageThread.findFirst({ where, select: THREAD_SELECT });
      if (row === null) return null;
      const unread = await this.unreadCounts(tx, viewerProfileId, [row]);
      return { row, unread: unread.get(row.id) ?? 0 };
    });
    return result === null ? null : this.toThreadView(result.row, result.unread);
  }

  /**
   * How many messages in each thread the viewer has not seen — their own
   * number, never a shared one.
   *
   * Two queries for the whole page rather than two per thread: the read
   * cursors come back in one `findMany`, and the counts in one `groupBy` whose
   * `OR` carries each thread's own cutoff. A thread with no cursor row has
   * never been opened, so every message from the other side counts.
   */
  private async unreadCounts(
    tx: Tx,
    viewerProfileId: string,
    threads: readonly { id: string }[],
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (threads.length === 0) return counts;

    const threadIds = threads.map((t) => t.id);
    const reads = await this.asReader(tx, viewerProfileId, () =>
      tx.messageRead.findMany({
        where: { threadId: { in: threadIds }, profileId: viewerProfileId },
        select: { threadId: true, lastReadAt: true },
      }),
    );
    const readAt = new Map(reads.map((r) => [r.threadId, r.lastReadAt]));

    const grouped = await tx.message.groupBy({
      by: ["threadId"],
      where: {
        // Your own messages are never unread to you, and a deleted one has
        // nothing left to read.
        senderProfileId: { not: viewerProfileId },
        deletedAt: null,
        OR: threadIds.map((threadId) => {
          const cutoff = readAt.get(threadId);
          return cutoff === undefined ? { threadId } : { threadId, createdAt: { gt: cutoff } };
        }),
      },
      _count: { _all: true },
    });

    for (const group of grouped) {
      counts.set(group.threadId, group._count._all);
    }
    return counts;
  }

  /**
   * The keyset predicate for "strictly after this cursor" under
   * `lastMessageAt DESC NULLS LAST, id DESC`.
   *
   * The null half is what makes this more than the usual two-clause cursor: an
   * undated thread sorts below every dated one, so a cursor on a dated row must
   * also admit the undated tail, and a cursor already in that tail must stay
   * inside it.
   */
  private afterCursor(cursor: DecodedCursor): Prisma.MessageThreadWhereInput[] {
    if (cursor.p === "") {
      return [{ lastMessageAt: null, id: { lt: cursor.t } }];
    }
    const at = new Date(cursor.p);
    return [
      { lastMessageAt: { lt: at } },
      { lastMessageAt: at, id: { lt: cursor.t } },
      { lastMessageAt: null },
    ];
  }

  private decode(raw: string | undefined): DecodedCursor | null {
    if (raw === undefined) return null;
    const decoded = decodeCursor(raw);
    const p = decoded["p"];
    const t = decoded["t"];
    if (typeof p !== "string" || typeof t !== "string") {
      throw new InvalidCursorError();
    }
    // "" is the legitimate encoding of "this thread has no messages yet";
    // anything else must parse as a date.
    if (p !== "" && Number.isNaN(Date.parse(p))) {
      throw new InvalidCursorError();
    }
    return { p, t };
  }

  private toThreadView(row: ThreadRow, unreadCount: number): MessageThreadView {
    return {
      id: row.id,
      warehouseId: row.warehouseId,
      warehouseName: row.warehouse.name,
      vendorMemberId: row.vendorMemberId,
      status: row.status as ThreadStatus,
      lastMessageAt: row.lastMessageAt?.toISOString() ?? null,
      lastMessagePreview: row.lastMessagePreview,
      unreadCount,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private toMessageRecord(row: MessageRow): MessageRecord {
    return {
      id: row.id,
      threadId: row.threadId,
      senderProfileId: row.senderProfileId,
      senderName: row.sender.fullName,
      senderKind: row.senderKind as SenderKind,
      // A deleted message keeps its row for the audit trail, but its text is
      // not part of the conversation any more.
      body: row.deletedAt === null ? row.body : null,
      // A deleted message keeps its attachment rows for the audit trail, but
      // they stop being part of the conversation along with its text.
      attachments: row.deletedAt === null ? row.attachments : [],
      orderRefs:
        row.deletedAt === null
          ? row.orderRefs.map((ref) => ({
              orderId: ref.orderId,
              orderNumber: ref.orderNumber,
              // The order can be gone while the reference survives (the
              // snapshot is what keeps the mention readable), so status is
              // whatever the join found, not an assumption.
              status: ref.order?.status ?? null,
            }))
          : [],
      deletedAt: row.deletedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private tenantTx<T>(companyId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await setTenantContext(tx, companyId);
      return fn(tx);
    });
  }
}
