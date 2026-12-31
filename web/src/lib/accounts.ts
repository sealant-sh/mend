import { MAX_PASSWORD_BYTES, MIN_PASSWORD_BYTES } from "#/api/types.ts";

/**
 * What is wrong with a new account's fields, as the server would say (pkg/api, `store.login_ok`),
 * checked before anything is sent. Each problem is a sentence under its field.
 */
export interface AccountProblems {
  readonly name?: string;
  readonly login?: string;
  readonly password?: string;
  readonly confirm?: string;
}

const encoder = new TextEncoder();

/** `store.login_ok`: 1 to 64 lowercase letters, digits, `.`, `_` or `-`, starting with a letter or a digit. */
export const loginProblem = (login: string): string | undefined => {
  const l = login.trim().toLowerCase();
  if (l === "") return "Choose a login: the name you sign in with.";
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(l)) return "Use 1 to 64 lowercase letters, digits, dots, underscores or dashes, starting with a letter or a digit.";
  return undefined;
};

export const passwordProblem = (password: string): string | undefined => {
  const bytes = encoder.encode(password).length;
  if (bytes < MIN_PASSWORD_BYTES) return `Use at least ${MIN_PASSWORD_BYTES} characters.`;
  if (bytes > MAX_PASSWORD_BYTES) return `Use at most ${MAX_PASSWORD_BYTES} bytes.`;
  return undefined;
};

export const newPasswordProblems = (fields: { readonly password: string; readonly confirm: string }): AccountProblems => {
  const password = passwordProblem(fields.password);
  const confirm = fields.confirm !== fields.password ? "The two passwords are not the same." : undefined;
  return { ...(password === undefined ? {} : { password }), ...(confirm === undefined ? {} : { confirm }) };
};

export const accountProblems = (fields: { readonly name: string; readonly login: string; readonly password: string; readonly confirm: string }): AccountProblems => {
  const name = fields.name.trim() === "" ? "Give your name, as others in the organization will see it." : encoder.encode(fields.name).length > 200 ? "Use at most 200 bytes." : undefined;
  const login = loginProblem(fields.login);
  return { ...(name === undefined ? {} : { name }), ...(login === undefined ? {} : { login }), ...newPasswordProblems(fields) };
};

/** What the foot of a form says while fields need fixing. */
export const fixFieldsNote = (count: number): string => (count === 1 ? "Fix the field above to go on." : `Fix the ${count} fields above to go on.`);
