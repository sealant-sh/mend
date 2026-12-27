import {
  IgnoredDeclaration,
  RecipeRefusal,
  RepoRelativePath,
  repositoryServiceName,
  type ServiceDependency,
  ServiceRecipe,
  SetupDeclaration,
} from "@mend/domain/workbench";

import { MEND_TOML, type MendTomlFile, type RecipeFileError } from "./recipes.ts";
import { shellQuote } from "./workspace-files.ts";

/** One repository's file as it was read, in a worktree of several. */
export interface RepositoryFile {
  readonly repository: string;
  readonly file: MendTomlFile | RecipeFileError;
}

/** A path of one repository's, from the folder that holds them all. */
const pathIn = (repository: string, path: string | null): RepoRelativePath =>
  RepoRelativePath.make(path === null ? repository : `${repository}/${path}`);

const isRefusedFile = (file: RepositoryFile["file"]): file is RecipeFileError => "_tag" in file;

/**
 * Every repository's `.mend/mend.toml` as one (docs/adr/0032, "`.mend/` belongs to each
 * repository"). A repository's file is written as if it were alone, so what it names stays its
 * own: its Services become `<repository>/<service>`, run in its directory, and wait on each other
 * by their bare names. `<repository>/<service>` in `depends` is another repository's. Every
 * repository's `[setup]` runs, each step in its own directory. A file that can't be read refuses
 * its own Services and no other's.
 *
 * A worktree has one preview and one set of resources: the first repository to declare a preview
 * names it, and the first repository's `[resource.*]` tables are the ones read.
 */
export const acrossRepositories = (files: ReadonlyArray<RepositoryFile>): MendTomlFile => {
  const recipes: Array<ServiceRecipe> = [];
  const refused: Array<RecipeRefusal> = [];
  const ignored: Array<IgnoredDeclaration> = [];
  const steps: Array<string> = [];
  const inputs: Array<RepoRelativePath> = [];
  let preview: { readonly service: string; readonly fixed: boolean; readonly by: string } | null =
    null;
  for (const { repository, file } of files) {
    if (isRefusedFile(file)) {
      refused.push(
        new RecipeRefusal({
          name: null,
          key: `${repository}/${file.path}`,
          message: file.message,
        }),
      );
      continue;
    }
    const named = (name: string) => repositoryServiceName(repository, name);
    /** A file-level key says whose file it is in. */
    const placed = <D extends { readonly name: string | null; readonly key: string }>(item: D) =>
      item.name === null
        ? { ...item, key: `${repository}: ${item.key}` }
        : { ...item, name: named(item.name) };
    for (const recipe of file.recipes)
      recipes.push(
        new ServiceRecipe({
          ...recipe,
          name: named(recipe.name),
          cwd: pathIn(repository, recipe.cwd),
          depends: recipe.depends.map((dependency) => dependencyIn(repository, dependency)),
        }),
      );
    refused.push(...file.refused.map((item) => new RecipeRefusal(placed(item))));
    ignored.push(...file.ignored.map((item) => new IgnoredDeclaration(placed(item))));
    if (file !== files[0]?.file)
      ignored.push(
        ...file.resources.map(
          ({ name }) =>
            new IgnoredDeclaration({ name: null, key: `${repository}: resource.${name}` }),
        ),
      );
    if (file.preview !== null) {
      if (preview === null)
        preview = {
          service: named(file.preview),
          fixed: file.fixedPreview ?? false,
          by: repository,
        };
      else ignored.push(new IgnoredDeclaration({ name: null, key: `${repository}: preview` }));
    }
    if (file.setup !== null) {
      steps.push(...file.setup.run.map((step) => `cd ${shellQuote(repository)} && { ${step}\n}`));
      inputs.push(...file.setup.inputs.map((path) => pathIn(repository, path)));
    }
  }
  const first = files[0]?.file;
  const [step, ...others] = steps;
  return {
    path: MEND_TOML,
    recipes,
    resources: first === undefined || isRefusedFile(first) ? [] : first.resources,
    refused,
    ignored,
    preview: preview?.service ?? null,
    fixedPreview: preview?.fixed ?? false,
    setup: step === undefined ? null : new SetupDeclaration({ run: [step, ...others], inputs }),
  };
};

const dependencyIn = (repository: string, dependency: ServiceDependency): ServiceDependency =>
  typeof dependency !== "string" || dependency.includes("/")
    ? dependency
    : repositoryServiceName(repository, dependency);

/**
 * The recipes saved on the project, in a worktree of several repositories. One runs in the
 * repository its directory starts with, else in the first, where every one of them ran while the
 * project had one. What it waits on is another saved recipe of that name, else the Service of that
 * name in the repository it runs in. A name the first repository's file declares is still that
 * file's.
 */
export const projectRecipesAcross = (
  recipes: ReadonlyArray<ServiceRecipe>,
  repositories: ReadonlyArray<string>,
  declared: MendTomlFile,
): ReadonlyArray<ServiceRecipe> => {
  const [first] = repositories;
  if (first === undefined) return recipes;
  const saved = new Set(recipes.map(({ name }) => name));
  const inFile = new Set(
    [...declared.recipes, ...declared.refused].flatMap(({ name }) => (name === null ? [] : [name])),
  );
  return recipes.map((recipe) => {
    const directory = recipe.cwd?.split("/")[0];
    const repository = repositories.find((name) => name === directory) ?? null;
    return new ServiceRecipe({
      ...recipe,
      cwd: repository === null ? pathIn(first, recipe.cwd) : recipe.cwd,
      depends: recipe.depends.map((dependency) =>
        typeof dependency === "string" && saved.has(dependency)
          ? dependency
          : dependencyIn(repository ?? first, dependency),
      ),
      shadowedBy: inFile.has(repositoryServiceName(first, recipe.name)) ? "file" : null,
    });
  });
};
