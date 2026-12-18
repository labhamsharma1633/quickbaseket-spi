const { Types } = require('mongoose');
const Product = require('../../models/product.model');
const Inventory = require('../../models/inventory.model');
const { badRequest, notFound } = require('../../utils/http-error');

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toListItem(p, inv) {
  return {
    id: String(p._id),
    name: p.name,
    price: p.price,
    mrp: p.mrp,
    image: p.images[0] || null,
    categoryId: String(p.categoryId),
    stock: inv ? inv.stock : 0,
    inStock: !!inv && inv.stock > 0,
  };
}

/**
 * Products of one store, optionally filtered by category and searched by name.
 * Query: categoryId, q, sort (popular | price_asc | price_desc), page, limit
 */
async function listStoreProducts(storeId, query) {
  if (!Types.ObjectId.isValid(storeId)) throw notFound('Store not found');
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(query.limit) || 20));

  const filter = { vendorId: storeId, status: 'active' };
  if (query.categoryId) {
    if (typeof query.categoryId !== 'string' || !Types.ObjectId.isValid(query.categoryId)) {
      throw badRequest('Invalid categoryId');
    }
    filter.categoryId = query.categoryId;
  }
  if (query.q && typeof query.q === 'string') {
    const clean = query.q.trim().slice(0, 100);
    if (clean) filter.name = { $regex: escapeRegex(clean), $options: 'i' };
  }

  let sort = { popularityScore: -1 };
  if (query.sort === 'price_asc') sort = { price: 1 };
  if (query.sort === 'price_desc') sort = { price: -1 };

  const [pageItems, total] = await Promise.all([
    Product.find(filter)
      .select('name price mrp images categoryId')
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Product.countDocuments(filter),
  ]);

  const invDocs =
    pageItems.length > 0
      ? await Inventory.find({ productId: { $in: pageItems.map((p) => p._id) } })
          .select('productId stock')
          .lean()
      : [];
  const invByProductId = new Map(invDocs.map((inv) => [String(inv.productId), inv]));

  const items = pageItems.map((p) => toListItem(p, invByProductId.get(String(p._id))));

  return { items, page, limit, total };
}

async function getProductDetails(productId) {
  if (!Types.ObjectId.isValid(productId)) throw notFound('Product not found');
  const product = await Product.findById(productId)
    .populate('vendorId', 'storeName storeAddress storeLat storeLng isOpen rating ratingCount')
    .populate('categoryId', 'name')
    .lean();
  if (!product || product.status !== 'active') throw notFound('Product not found');

  const inv = await Inventory.findOne({ productId: product._id }).select('stock').lean();
  const vendor = product.vendorId;
  const category = product.categoryId;

  return {
    id: String(product._id),
    name: product.name,
    description: product.description,
    price: product.price,
    mrp: product.mrp,
    images: product.images,
    attributes: product.attributes,
    category: { id: String(category._id), name: category.name },
    store: {
      id: String(vendor._id),
      name: vendor.storeName,
      address: vendor.storeAddress,
      lat: vendor.storeLat,
      lng: vendor.storeLng,
      isOpen: vendor.isOpen,
      rating: vendor.rating,
      ratingCount: vendor.ratingCount,
    },
    stock: inv ? inv.stock : 0,
    inStock: !!inv && inv.stock > 0,
  };
}

module.exports = { listStoreProducts, getProductDetails, toListItem };
