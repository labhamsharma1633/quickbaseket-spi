const Category = require('../../models/category.model');
const Product = require('../../models/product.model');
const { cached } = require('../../config/redis');

const CATEGORIES_CACHE_KEY = 'qb:categories:v1';
const CATEGORIES_TTL_SEC = 60;

/** All active categories with how many active products each has. Shown on the app's home screen. */
async function listCategories() {
  return cached(CATEGORIES_CACHE_KEY, CATEGORIES_TTL_SEC, async () => {
    const [categories, counts] = await Promise.all([
      Category.find({ isActive: true }).sort({ sortOrder: 1 }).lean(),
      Product.aggregate([
        { $match: { status: 'active' } },
        { $group: { _id: '$categoryId', count: { $sum: 1 } } },
      ]),
    ]);
    const countById = new Map(counts.map((c) => [String(c._id), c.count]));

    return categories.map((c) => ({
      id: String(c._id),
      name: c.name,
      slug: c.slug,
      image: c.image,
      productCount: countById.get(String(c._id)) || 0,
    }));
  });
}

module.exports = { listCategories, CATEGORIES_CACHE_KEY };
