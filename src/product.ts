/**
 * Product identity.
 *
 * `product.yaml` at the package root is the single source of truth, parsed by
 * `@triflarejs/libproduct`. Browsers cannot read a file beside the module, so
 * `scripts/build-product.js` embeds the parsed manifest in `product-data.ts` at
 * build time.
 */
import type { ProductManifest } from '@triflarejs/libproduct';
import { PRODUCT_DATA } from './product-data.js';

export type ProductDefaults = {
  configFilename: string;
  sourceExtension: string;
};

export type Product = ProductManifest;

/** Metadata generated from `product.yaml`. */
export const DEFAULT_PRODUCT: Product = PRODUCT_DATA;

export function loadProduct(): Product {
  return DEFAULT_PRODUCT;
}
