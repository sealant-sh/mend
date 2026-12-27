import { diffTextAcross } from "@mend/domain/workbench";

import type {
  ChangeTourDto,
  OpenReviewResultDto,
  ReviewCommentDto,
  ReviewDiffDto,
  ReviewDiffFileDto,
  SliceCommentTargetDto,
} from "./api.ts";
import { changeFileOf, type ChangeFile, fileGroups, type FileGroup } from "./change-files.ts";
import { tourDigestTexts } from "./tour.ts";

/**
 * One review of a worktree of several repositories (docs/adr/0032). Each repository has a change,
 * a slice and comments of its own on the server, all named by paths in that repository. The view
 * reads them as one: a file's path starts with its repository's name, as it does in the workspace,
 * and what the person writes goes back to the repository it is on.
 */

/** One repository of the review, as opening it answers. */
export type ReviewRepositoryDto = NonNullable<OpenReviewResultDto["repositories"]>[number];

/** A comment as the view reads it: with its repository, when the worktree has several. */
export type ViewComment = ReviewCommentDto & { readonly repository?: string };

const inRepository = (name: string, path: string | null): string | null =>
  path === null ? null : `${name}/${path}`;

/** The repository a path of the view starts with, and the rest of it. A name holds no slash. */
const splitRepository = (path: string): { readonly name: string; readonly path: string } => {
  const at = path.indexOf("/");
  return { name: path.slice(0, at), path: path.slice(at + 1) };
};

const placedFile = (name: string, file: ReviewDiffFileDto): ReviewDiffFileDto => ({
  ...file,
  oldPath: inRepository(name, file.oldPath),
  newPath: inRepository(name, file.newPath),
});

/** What one repository's slice reads; null for one with nothing changed in the range. */
export interface RepositoryReview {
  readonly repository: ReviewRepositoryDto;
  readonly review: ReviewDiffDto | null;
}

/**
 * The repositories' diffs as one review, on the slice the review was opened on (`own`). Null parts
 * are repositories with nothing changed.
 */
export const reviewAcross = (
  own: ReviewDiffDto,
  parts: ReadonlyArray<RepositoryReview>,
): ReviewDiffDto => {
  const read = parts.flatMap(({ repository, review }) =>
    review === null ? [] : [{ name: repository.name, review }],
  );
  const unchanged = read.flatMap(({ name, review }) =>
    (review.unchangedInRange ?? []).map((path) => `${name}/${path}`),
  );
  return {
    ...own,
    files: read.flatMap(({ name, review }) => review.files.map((file) => placedFile(name, file))),
    anchorFiles: read.flatMap(({ name, review }) =>
      review.anchorFiles.map((file) => placedFile(name, file)),
    ),
    worktreeChangedSinceSnapshot: read.some(({ review }) => review.worktreeChangedSinceSnapshot),
    ...(own.unchangedInRange === undefined ? {} : { unchangedInRange: unchanged }),
  };
};

/**
 * One repository's comments as the view reads them. `own` is the change the review was opened on: a
 * comment there on no file is about the whole worktree, and names no repository.
 */
export const commentsIn = (
  name: string,
  own: boolean,
  comments: ReadonlyArray<ReviewCommentDto>,
): ReadonlyArray<ViewComment> =>
  comments.map((comment) => ({
    ...comment,
    ...(own && comment.file === null ? {} : { repository: name }),
    file: inRepository(name, comment.file),
    ...(comment.placement === undefined
      ? {}
      : {
          placement: { ...comment.placement, path: inRepository(name, comment.placement.path) },
        }),
    ...(comment.replies === undefined
      ? {}
      : {
          replies: comment.replies.map((reply) => ({
            ...reply,
            file: inRepository(name, reply.file),
          })),
        }),
  }));

/** A comment's path in its own repository: what the agent's message is written from. */
export const bareFile = (comment: ViewComment): string | null =>
  comment.repository === undefined || comment.file === null
    ? comment.file
    : comment.file.slice(comment.repository.length + 1);

/** Where a new comment is saved: a change and its slice, and the target by that change's paths. */
export interface CommentPlace {
  readonly changeId: string;
  readonly sliceId: string;
  readonly target: SliceCommentTargetDto;
}

/**
 * Where a comment on `target`, by the view's paths, is saved: on the repository its file is in. One
 * on the whole change is the review's own, as is every comment when the worktree is one repository.
 */
export const commentPlace = (
  own: { readonly changeId: string; readonly sliceId: string },
  repositories: ReadonlyArray<ReviewRepositoryDto>,
  target: SliceCommentTargetDto,
): CommentPlace => {
  const path = target.newPath ?? target.oldPath;
  if (repositories.length === 0 || path === null) return { ...own, target };
  const { name } = splitRepository(path);
  const repository = repositories.find((each) => each.name === name);
  if (repository === undefined || repository.slice === null) return { ...own, target };
  const bare = (each: string | null) => (each === null ? null : splitRepository(each).path);
  return {
    changeId: repository.changeId,
    sliceId: repository.slice.id,
    target: { ...target, oldPath: bare(target.oldPath), newPath: bare(target.newPath) },
  };
};

/** The tour with each stop's file by the view's path. */
export const tourAcross = (tour: ChangeTourDto): ChangeTourDto => ({
  ...tour,
  stops: tour.stops.map((stop) =>
    stop.repository === undefined
      ? stop
      : { ...stop, file: inRepository(stop.repository, stop.file) },
  ),
});

/**
 * The texts whose digest a tour written from exactly these diffs has (`tourDigestTexts`): each
 * repository's patch can be in either order on its own.
 */
export const tourTextsAcross = (parts: ReadonlyArray<RepositoryReview>): ReadonlyArray<string> => {
  let texts: ReadonlyArray<ReadonlyArray<{ readonly name: string; readonly diff: string }>> = [[]];
  for (const { repository, review } of parts) {
    if (review === null) continue;
    const orders = tourDigestTexts(review.patch);
    texts = texts.flatMap((before) =>
      orders.map((diff) => [...before, { name: repository.name, diff }]),
    );
  }
  return texts.map(diffTextAcross);
};

/** One repository in the file list: its heading's facts, and its files. */
export interface RepositoryFiles {
  readonly name: string;
  readonly branch: string;
  readonly baseRef: string | null;
  readonly groups: ReadonlyArray<FileGroup>;
  readonly additions: number;
  readonly deletions: number;
}

/** The review's files under their repositories, in the project's order, unchanged ones included. */
export const repositoryFiles = (
  repositories: ReadonlyArray<ReviewRepositoryDto>,
  files: ReadonlyArray<ReviewDiffFileDto>,
): ReadonlyArray<RepositoryFiles> =>
  repositories.map(({ name, branch, baseRef }) => {
    const own = files
      .filter((file) => (file.newPath ?? file.oldPath ?? "").startsWith(`${name}/`))
      .map((file) => changeFileOf(file, name));
    const sum = (count: (file: ChangeFile) => number) =>
      own.reduce((total, file) => total + count(file), 0);
    return {
      name,
      branch,
      baseRef,
      groups: fileGroups(own),
      additions: sum((file) => file.additions),
      deletions: sum((file) => file.deletions),
    };
  });

/** "2 of 3 repositories changed". */
export const repositoriesChangedWords = (repositories: ReadonlyArray<RepositoryFiles>): string =>
  `${repositories.filter(({ groups }) => groups.length > 0).length} of ${repositories.length} repositories changed`;
