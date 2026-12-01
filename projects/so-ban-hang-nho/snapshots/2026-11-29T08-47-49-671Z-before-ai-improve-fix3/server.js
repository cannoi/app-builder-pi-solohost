const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 8080;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const DATA_DIR = path.join(__dirname, 'data');
try {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o777 });
  }
} catch (e) {
  console.error('Failed to create data directory:', e);
}

const DB_FILE = path.join(DATA_DIR, 'db.json');

function readDb() {
  const initial = {
    products: [
      { id: 1, name: 'Cà phê sữa đá', price: 25000, stock: 50, category: 'Đồ uống' },
      { id: 2, name: 'Bánh mì thịt nguội', price: 30000, stock: 30, category: 'Đồ ăn' },
      { id: 3, name: 'Trà đào cam sả', price: 35000, stock: 40, category: 'Đồ uống' }
    ],
    customers: [
      { id: 1, name: 'Nguyễn Văn A', phone: '0901234567', totalSpent: 120000 },
      { id: 2, name: 'Trần Thị B', phone: '0988765432', totalSpent: 65000 }
    ],
    orders: [
      {
        id: 1001,
        customerName: 'Nguyễn Văn A',
        phone: '0901234567',
        items: [{ productId: 1, name: 'Cà phê sữa đá', price: 25000, quantity: 2, subtotal: 50000 }],
        total: 50000,
        createdAt: new Date(Date.now() - 3600000 * 2).toISOString()
      }
    ]
  };
  if (!fs.existsSync(DB_FILE)) {
    try {
      fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2));
    } catch (e) {}
    return initial;
  }
  try {
    const content = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object') return initial;
    return {
      products: Array.isArray(parsed.products) ? parsed.products : initial.products,
      customers: Array.isArray(parsed.customers) ? parsed.customers : initial.customers,
      orders: Array.isArray(parsed.orders) ? parsed.orders : initial.orders
    };
  } catch (e) {
    return initial;
  }
}

function writeDb(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', app: 'So Ban Hang Nho', time: new Date().toISOString() });
});

// API: Dashboard stats
app.get('/api/dashboard', (req, res) => {
  try {
    const db = readDb() || {};
    if (!db.orders) db.orders = [];
    if (!db.products) db.products = [];
    if (!db.customers) db.customers = [];

    const today = new Date().toISOString().slice(0, 10);
    const todayOrders = db.orders.filter(o => {
      try {
        return o && o.createdAt && typeof o.createdAt === 'string' && o.createdAt.slice(0, 10) === today;
      } catch (e) {
        return false;
      }
    });
    const totalRevenue = todayOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0);
    const recentOrders = [...db.orders].slice(-5).reverse();
    
    res.json({
      todayRevenue,
      todayOrderCount: todayOrders.length,
      totalProducts: db.products.length,
      totalCustomers: db.customers.length,
      recentOrders
    });
  } catch (err) {
    console.error('Error in /api/dashboard:', err);
    res.status(500).json({ error: 'Internal Server Error', message: err.message });
  }
});

// API: Products
app.get('/api/products', (req, res) => {
  const db = readDb();
  res.json(db.products);
});

app.post('/api/products', (req, res) => {
  const { name, price, stock, category } = req.body;
  if (!name || price === undefined || stock === undefined) {
    return res.status(400).json({ error: 'Vui lòng điền đầy đủ tên, giá và tồn kho' });
  }
  const db = readDb();
  const newProduct = {
    id: Date.now(),
    name: name.trim(),
    price: Number(price),
    stock: Number(stock),
    category: category ? category.trim() : 'Khác'
  };
  db.products.push(newProduct);
  writeDb(db);
  res.status(201).json(newProduct);
});

app.put('/api/products/:id', (req, res) => {
  const id = Number(req.params.id);
  const { name, price, stock, category } = req.body;
  const db = readDb();
  const idx = db.products.findIndex(p => p.id === id);
  if (idx === -1) return res.status(404).json({ error: 'Không tìm thấy sản phẩm' });

  db.products[idx] = {
    ...db.products[idx],
    name: name !== undefined ? name.trim() : db.products[idx].name,
    price: price !== undefined ? Number(price) : db.products[idx].price,
    stock: stock !== undefined ? Number(stock) : db.products[idx].stock,
    category: category !== undefined ? category.trim() : db.products[idx].category
  };
  writeDb(db);
  res.json(db.products[idx]);
});

app.delete('/api/products/:id', (req, res) => {
  const id = Number(req.params.id);
  const db = readDb();
  db.products = db.products.filter(p => p.id !== id);
  writeDb(db);
  res.json({ success: true });
});

// API: Customers
app.get('/api/customers', (req, res) => {
  const db = readDb();
  res.json(db.customers);
});

app.post('/api/customers', (req, res) => {
  const { name, phone } = req.body;
  if (!name || !phone) {
    return res.status(400).json({ error: 'Vui lòng nhập tên và số điện thoại khách hàng' });
  }
  const db = readDb();
  const exists = db.customers.find(c => c.phone === phone.trim());
  if (exists) {
    return res.status(400).json({ error: 'Số điện thoại này đã tồn tại trong hệ thống' });
  }
  const newCust = {
    id: Date.now(),
    name: name.trim(),
    phone: phone.trim(),
    totalSpent: 0
  };
  db.customers.push(newCust);
  writeDb(db);
  res.status(201).json(newCust);
});

// API: Orders
app.get('/api/orders', (req, res) => {
  const db = readDb();
  res.json(db.orders.reverse());
});

app.post('/api/orders', (req, res) => {
  const { customerId, customerName, phone, items } = req.body;
  if (!items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Giỏ hàng trống, không thể tạo đơn hàng' });
  }
  const db = readDb();

  let total = 0;
  const processedItems = [];

  for (const item of items) {
    const prod = db.products.find(p => p.id === Number(item.productId));
    if (!prod) {
      return res.status(400).json({ error: `Sản phẩm ID ${item.productId} không tồn tại` });
    }
    if (prod.stock < item.quantity) {
      return res.status(400).json({ error: `Sản phẩm "${prod.name}" chỉ còn ${prod.stock} trong kho` });
    }
    prod.stock -= Number(item.quantity);
    const subtotal = prod.price * Number(item.quantity);
    total += subtotal;
    processedItems.push({
      productId: prod.id,
      name: prod.name,
      price: prod.price,
      quantity: Number(item.quantity),
      subtotal
    });
  }

  const newOrder = {
    id: Date.now(),
    customerName: customerName ? customerName.trim() : 'Khách lẻ',
    phone: phone ? phone.trim() : 'Không có',
    items: processedItems,
    total,
    createdAt: new Date().toISOString()
  };

  // update customer total spent if customer exists
  if (phone) {
    const cust = db.customers.find(c => c.phone === phone.trim());
    if (cust) {
      cust.totalSpent = (cust.totalSpent || 0) + total;
    } else {
      db.customers.push({
        id: Date.now() + 1,
        name: customerName ? customerName.trim() : 'Khách lẻ',
        phone: phone.trim(),
        totalSpent: total
      });
    }
  }

  db.orders.push(newOrder);
  writeDb(db);

  res.status(201).json(newOrder);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Sổ Bán Hàng Nhỏ đang chạy tại cổng ${PORT}`);
});
