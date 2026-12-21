/**
 * Product-derived names and filenames.
 *
 * Everything here reads the active product, so a rebrand never leaves a stale
 * literal behind.
 */
import { getProductSection } from '@triflarejs/libproduct';
import { loadProduct, type Product, type ProductDefaults } from './product.js';

const DEFAULT_DEFAULTS: ProductDefaults = {
  configFilename: 'fx.yaml',
  sourceExtension: '.tfx',
};

function productDefaults(product: Product): ProductDefaults {
  return getProductSection(product, 'defaults', DEFAULT_DEFAULTS);
}

export function brand(): Product {
  return loadProduct();
}

export function productName(product = brand()): string {
  return product.name;
}

export function productVersion(product = brand()): string {
  return product.version ?? '';
}

export function configFilename(product = brand()): string {
  return productDefaults(product).configFilename;
}

export function configFilenames(product = brand()): string[] {
  const base = configFilename(product);
  if (base.endsWith('.yml')) return [base, `${base.slice(0, -4)}.yaml`];
  if (base.endsWith('.yaml')) return [base, `${base.slice(0, -5)}.yml`];
  return [base];
}

export function sourceExtension(product = brand()): string {
  return productDefaults(product).sourceExtension;
}
