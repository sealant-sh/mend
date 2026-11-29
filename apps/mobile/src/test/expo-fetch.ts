// `expo/fetch` in a test, as on the web (expo/src/winter/fetch/fetch.web.ts): the platform's fetch,
// read when called, so a test's stubbed fetch answers.
export const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init);
