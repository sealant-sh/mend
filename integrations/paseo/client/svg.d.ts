// Paseo's plugin compiler bundles an imported .svg file as its markup.
declare module "*.svg" {
  const markup: string;
  export default markup;
}
