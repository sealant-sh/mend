import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import {
  type MessageImage,
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_BYTES_PER_MESSAGE,
  MEND_IMAGE_MAX_BYTES,
  detectImageType,
  parseDataUrl,
  newAttachmentId,
} from "../images.ts";
import type { StoredImage } from "../state.ts";
import type { PersonHub } from "./api.ts";
import type { HubBase } from "./context.ts";
import { ThreadCommandRefused } from "./errors.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptChoices } from "./kept-choices.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { messageImageOf } from "./model.ts";
import type { NextChoices } from "./next-choices.ts";
import { refused, TOO_MANY_IMAGE_BYTES } from "./refusals.ts";

/**
 * The person's images: kept with their bytes, served, deleted, and bound to the message that
 * carries them.
 */
export const makeImageStore = (h: HubBase & KeptThreads & KeptChoices & HubState & NextChoices) => {
  const { images, keeper, locked, selectionRefusal, sessionIdOf, imageState } = h;
  const imageOf = (imageId: string): MessageImage | null => {
    const image = images.get(imageId);
    return image === undefined ? null : messageImageOf(image);
  };
  const keepImageBytes = (uploads: ReadonlyArray<StoredImage & { readonly bytes: Uint8Array }>) =>
    Effect.gen(function* () {
      if (keeper === null) return yield* refused("Images need a paired person to keep them for.");
      if (uploads.length > MAX_IMAGES_PER_MESSAGE) {
        return yield* refused(`A message carries at most ${MAX_IMAGES_PER_MESSAGE} images.`);
      }
      if (
        uploads.reduce((bytes, upload) => bytes + upload.sizeBytes, 0) > MAX_IMAGE_BYTES_PER_MESSAGE
      ) {
        return yield* refused(TOO_MANY_IMAGE_BYTES);
      }
      const kept: Array<StoredImage & { readonly bytes: Uint8Array }> = [];
      for (const upload of uploads) {
        if (upload.bytes.byteLength !== upload.sizeBytes) {
          return yield* refused(`${upload.name}'s size does not match its payload.`);
        }
        if (upload.bytes.byteLength > MEND_IMAGE_MAX_BYTES) {
          return yield* refused(
            `${upload.name} is larger than Mend's ${MEND_IMAGE_MAX_BYTES / 1024 / 1024} MiB for an image.`,
          );
        }
        // Mend reads the format from the bytes, as here: a PNG, JPEG, GIF or WebP.
        const mimeType = detectImageType(upload.bytes);
        if (mimeType === null) {
          return yield* refused(`${upload.name} is not a PNG, JPEG, GIF or WebP image.`);
        }
        kept.push({
          ...upload,
          mimeType,
        });
      }
      yield* imageState.saveImages(keeper.id, kept, yield* Clock.currentTimeMillis).pipe(
        Effect.mapError(
          () =>
            new ThreadCommandRefused({
              reason: "The gateway could not keep the images.",
              authorization: false,
            }),
        ),
      );
      for (const { bytes: _bytes, ...image } of kept) images.set(image.id, image);
      return kept.map(messageImageOf);
    });
  const persistImages: PersonHub["persistImages"] = (request) =>
    Effect.gen(function* () {
      // Refuse an oversized batch before allocating its decoded data-URL bodies.
      if (request.uploads.length > MAX_IMAGES_PER_MESSAGE)
        return yield* refused(`A message carries at most ${MAX_IMAGES_PER_MESSAGE} images.`);
      if (
        request.uploads.reduce((total, upload) => total + upload.sizeBytes, 0) >
        MAX_IMAGE_BYTES_PER_MESSAGE
      )
        return yield* refused(TOO_MANY_IMAGE_BYTES);
      const uploads: Array<StoredImage & { readonly bytes: Uint8Array }> = [];
      for (const [position, upload] of request.uploads.entries()) {
        const parsed = parseDataUrl(upload.dataUrl);
        if (parsed === null || parsed.mimeType !== upload.mimeType.toLowerCase())
          return yield* refused(`${upload.name} is not an image payload.`);
        uploads.push({
          id: newAttachmentId(),
          threadId: request.threadId,
          messageId: request.messageId,
          position,
          name: upload.name,
          mimeType: upload.mimeType,
          sizeBytes: upload.sizeBytes,
          placement: null,
          bytes: parsed.bytes,
        });
      }
      return yield* keepImageBytes(uploads);
    });
  const persistUploadedImage: PersonHub["persistUploadedImage"] = (image) =>
    locked(
      keepImageBytes([{ ...image, threadId: "", messageId: "", position: 0, placement: null }]),
    ).pipe(Effect.asVoid);
  const deleteUploadedImage: PersonHub["deleteUploadedImage"] = (imageId) =>
    locked(
      Effect.gen(function* () {
        if (keeper === null || images.get(imageId)?.threadId !== "") return;
        yield* imageState.deleteUploadedImage(keeper.id, imageId).pipe(
          Effect.mapError(
            () =>
              new ThreadCommandRefused({
                reason: "The gateway could not remove the upload.",
                authorization: false,
              }),
          ),
        );
        images.delete(imageId);
      }),
    );
  const bindUploadedImages = (
    imageIds: ReadonlyArray<string>,
    threadId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      const invalid = selectionRefusal(
        imageIds,
        (image) => sessionIdOf(image.threadId) === sessionIdOf(threadId),
      );
      if (invalid !== null) return yield* refused(invalid);
      if (keeper === null) return yield* refused("Images need a paired person to keep them for.");
      const pending = imageIds.flatMap((id, position) => {
        const image = images.get(id);
        return image?.threadId === "" ? [{ ...image, threadId, messageId, position }] : [];
      });
      if (pending.length === 0) return;
      yield* imageState.claimImages(keeper.id, pending).pipe(
        Effect.mapError(
          () =>
            new ThreadCommandRefused({
              reason: "The gateway could not claim the uploads.",
              authorization: false,
            }),
        ),
      );
      for (const image of pending) images.set(image.id, image);
    });
  return { bindUploadedImages, deleteUploadedImage, imageOf, persistImages, persistUploadedImage };
};

export type ImageStore = ReturnType<typeof makeImageStore>;
