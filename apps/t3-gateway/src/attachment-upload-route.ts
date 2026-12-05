import { IncomingMessage } from "node:http";

import * as NodeStream from "@effect/platform-node/NodeStream";
import { Effect, Layer, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { AttachmentUploads, ImageUploadRefused, UPLOAD_PREFIX } from "./attachment-uploads.ts";

const readFailure = () =>
  new ImageUploadRefused({
    status: 400,
    message: "The image upload could not be read. Retry the upload.",
  });

/** The desktop and web clients POST raw image bytes without a bearer to the minted capability. */
export const AttachmentUploadRouteLayer: Layer.Layer<
  never,
  never,
  HttpRouter.HttpRouter | AttachmentUploads
> = Layer.unwrap(
  Effect.gen(function* () {
    const uploads = yield* AttachmentUploads;
    return HttpRouter.add(
      "POST",
      `${UPLOAD_PREFIX}/:token`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const { token = "" } = yield* HttpRouter.params;
        const source = request.source;
        // The default Node request stream destroys its socket when a size check stops reading.
        // Leave it open until the HTTP refusal has been sent, then close the connection.
        const body =
          source instanceof IncomingMessage
            ? NodeStream.fromReadable<Uint8Array, ImageUploadRefused>({
                evaluate: () => source,
                closeOnDone: false,
                chunkSize: 64 * 1024,
                onError: readFailure,
              })
            : request.stream.pipe(Stream.mapError(readFailure));
        yield* uploads.receive(token, request.headers["content-type"], body);
        return HttpServerResponse.empty({ status: 204, headers: { "cache-control": "no-store" } });
      }).pipe(
        Effect.catchTag("ImageUploadRefused", (error) =>
          Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { error: error.message },
              {
                status: error.status,
                headers: { "cache-control": "no-store", connection: "close" },
              },
            ),
          ),
        ),
      ),
    );
  }),
);
