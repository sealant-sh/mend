
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  GatewayStateError,
  type ImagePlacement,
  type SentImage,
  type StoredImage,
  decodeImageBytesRow,
  decodeImageIdRows,
  decodeImageRows,
  decodeSentImageRows,
  storedImageOf,
  GatewayDatabase,
} from "./state.ts";

/** Images a person pasted: saved, claimed by a turn, placed, sent and pruned. */
export interface GatewayImageStateShape {
  /** Keeps a person's images for a message, bytes and all, until the message is sent and after. */
  readonly saveImages: (
    mendUserId: string,
    images: ReadonlyArray<StoredImage & { readonly bytes: Uint8Array }>,
    at: number,
  ) => Effect.Effect<void, GatewayStateError>;
  /** Binds completed signed uploads to their first thread without copying the stored bytes. */
  readonly claimImages: (
    mendUserId: string,
    images: ReadonlyArray<Pick<StoredImage, "id" | "threadId" | "messageId" | "position">>,
  ) => Effect.Effect<void, GatewayStateError>;
  /** Deletes only an unclaimed upload owned by this person; sent/queued images are retained. */
  readonly deleteUploadedImage: (
    mendUserId: string,
    imageId: string,
  ) => Effect.Effect<void, GatewayStateError>;
  /** Every image a person attached, without its bytes. */
  readonly listImages: (
    mendUserId: string,
  ) => Effect.Effect<ReadonlyArray<StoredImage>, GatewayStateError>;
  /** One of a person's images, with its bytes, or null when it is not theirs or is gone. */
  readonly imageBytes: (
    mendUserId: string,
    imageId: string,
  ) => Effect.Effect<
    { readonly image: StoredImage; readonly bytes: Uint8Array } | null,
    GatewayStateError
  >;
  /** Records where Mend placed one of a person's images. */
  readonly recordImagePlacement: (
    mendUserId: string,
    imageId: string,
    placement: ImagePlacement,
  ) => Effect.Effect<void, GatewayStateError>;
  /** Records the images a message carried when Mend took its turn, in order. */
  readonly recordSentImages: (
    mendUserId: string,
    messageId: string,
    images: ReadonlyArray<SentImage>,
  ) => Effect.Effect<void, GatewayStateError>;
  /** Message id → the images it carried when sent, for each of a person's sent messages. */
  readonly listSentImages: (
    mendUserId: string,
  ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<SentImage>>, GatewayStateError>;
  /**
   * Lets go of images older than `before` that no sent message carried and no kept message
   * carries (a draft the client dropped), a person's or everyone's, and answers which.
   */
  readonly pruneImages: (
    before: number,
    mendUserId: string | null,
  ) => Effect.Effect<ReadonlyArray<string>, GatewayStateError>;
}

/** Images a person pasted: saved, claimed by a turn, placed, sent and pruned. */
export class GatewayImageState extends Context.Service<GatewayImageState, GatewayImageStateShape>()(
  "@mend/t3-gateway/GatewayImageState",
) {}

export const makeGatewayImageState: Effect.Effect<GatewayImageStateShape, never, GatewayDatabase> = Effect.gen(function* () {
    const { database, run, transaction, decoded } = yield* GatewayDatabase;
    const IMAGE_COLUMNS =
      "image_id, thread_id, message_id, position, name, mime_type, size_bytes, placed_session_id, placed_process_id, mend_path";
    const saveImages = (
      mendUserId: string,
      images: ReadonlyArray<StoredImage & { readonly bytes: Uint8Array }>,
      at: number,
    ) =>
      transaction("saveImages", () => {
        const insert = database.prepare(
          `INSERT OR REPLACE INTO images (
             image_id, mend_user_id, thread_id, message_id, position, name, mime_type, size_bytes,
             bytes, placed_session_id, placed_process_id, mend_path, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const image of images) {
          insert.run(
            image.id,
            mendUserId,
            image.threadId,
            image.messageId,
            image.position,
            image.name,
            image.mimeType,
            image.sizeBytes,
            image.bytes,
            image.placement?.sessionId ?? null,
            image.placement?.processId ?? null,
            image.placement?.path ?? null,
            at,
          );
        }
      });
    const claimImages: GatewayImageStateShape["claimImages"] = (mendUserId, images) =>
      transaction("claimImages", () => {
        const claim = database.prepare(
          `UPDATE images SET thread_id = ?, message_id = ?, position = ?
           WHERE mend_user_id = ? AND image_id = ? AND thread_id = ''`,
        );
        for (const image of images) {
          if (
            claim.run(image.threadId, image.messageId, image.position, mendUserId, image.id)
              .changes !== 1
          )
            throw new Error("The upload is no longer available.");
        }
      });
    const deleteUploadedImage = (mendUserId: string, imageId: string) =>
      run("deleteUploadedImage", () => {
        database
          .prepare("DELETE FROM images WHERE mend_user_id = ? AND image_id = ? AND thread_id = ''")
          .run(mendUserId, imageId);
      });
    const listImages = (mendUserId: string) =>
      run("listImages", () =>
        database
          .prepare(
            `SELECT ${IMAGE_COLUMNS} FROM images WHERE mend_user_id = ? ORDER BY message_id, position`,
          )
          .all(mendUserId),
      ).pipe(
        Effect.flatMap(decoded("listImages", decodeImageRows)),
        Effect.map((rows) => rows.map(storedImageOf)),
      );
    const imageBytes = (mendUserId: string, imageId: string) =>
      run("imageBytes", () =>
        database
          .prepare(
            `SELECT ${IMAGE_COLUMNS}, bytes FROM images WHERE mend_user_id = ? AND image_id = ?`,
          )
          .get(mendUserId, imageId),
      ).pipe(
        Effect.flatMap((row) =>
          row === undefined
            ? Effect.succeed(null)
            : decoded(
                "imageBytes",
                decodeImageBytesRow,
              )(row).pipe(
                Effect.map((decodedRow) => ({
                  image: storedImageOf(decodedRow),
                  bytes: decodedRow.bytes,
                })),
              ),
        ),
      );
    const recordImagePlacement = (mendUserId: string, imageId: string, placement: ImagePlacement) =>
      run("recordImagePlacement", () => {
        database
          .prepare(
            `UPDATE images SET placed_session_id = ?, placed_process_id = ?, mend_path = ?
              WHERE mend_user_id = ? AND image_id = ?`,
          )
          .run(placement.sessionId, placement.processId, placement.path, mendUserId, imageId);
      });
    const recordSentImages = (
      mendUserId: string,
      messageId: string,
      images: ReadonlyArray<SentImage>,
    ) =>
      transaction("recordSentImages", () => {
        database
          .prepare("DELETE FROM sent_images WHERE mend_user_id = ? AND message_id = ?")
          .run(mendUserId, messageId);
        const insert = database.prepare(
          `INSERT INTO sent_images (mend_user_id, message_id, position, image_id, mend_path)
           VALUES (?, ?, ?, ?, ?)`,
        );
        images.forEach((image, position) => {
          insert.run(mendUserId, messageId, position, image.imageId, image.path);
        });
      });
    const listSentImages = (mendUserId: string) =>
      run("listSentImages", () =>
        database
          .prepare(
            `SELECT message_id, image_id, mend_path FROM sent_images
              WHERE mend_user_id = ? ORDER BY message_id, position`,
          )
          .all(mendUserId),
      ).pipe(
        Effect.flatMap(decoded("listSentImages", decodeSentImageRows)),
        Effect.map((rows) => {
          const byMessage = new Map<string, Array<SentImage>>();
          for (const row of rows) {
            const sent = byMessage.get(row.message_id) ?? [];
            sent.push({ imageId: row.image_id, path: row.mend_path });
            byMessage.set(row.message_id, sent);
          }
          const answer: ReadonlyMap<string, ReadonlyArray<SentImage>> = byMessage;
          return answer;
        }),
      );
    const pruneImages = (before: number, mendUserId: string | null) =>
      run("pruneImages", () =>
        database
          .prepare(
            `DELETE FROM images
              WHERE created_at < ? AND (? IS NULL OR mend_user_id = ?)
                AND NOT EXISTS (SELECT 1 FROM sent_images s WHERE s.image_id = images.image_id)
                AND NOT EXISTS (
                  SELECT 1 FROM steer_messages s, json_each(s.record, '$.imageIds') j
                   WHERE s.mend_user_id = images.mend_user_id AND j.value = images.image_id
                )
                AND NOT EXISTS (
                  SELECT 1 FROM sent_steers s, json_each(s.record, '$.imageIds') j
                   WHERE s.mend_user_id = images.mend_user_id AND j.value = images.image_id
                )
                AND NOT EXISTS (
                  SELECT 1 FROM queued_messages q, json_each(q.image_ids) j
                   WHERE q.mend_user_id = images.mend_user_id AND j.value = images.image_id
                )
              RETURNING image_id`,
          )
          .all(before, mendUserId, mendUserId),
      ).pipe(
        Effect.flatMap(decoded("pruneImages", decodeImageIdRows)),
        Effect.map((rows) => rows.map((row) => row.image_id)),
      );

    return GatewayImageState.of({
      saveImages,
      claimImages,
      deleteUploadedImage,
      listImages,
      imageBytes,
      recordImagePlacement,
      recordSentImages,
      listSentImages,
      pruneImages,
    });
  });

export const GatewayImageStateLive: Layer.Layer<GatewayImageState, never, GatewayDatabase> = Layer.effect(
  GatewayImageState,
  makeGatewayImageState,
);
