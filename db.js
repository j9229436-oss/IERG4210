const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const bcrypt = require('bcryptjs');

const DB_PATH = path.join(__dirname, 'ecommerce.db');

const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) {
    console.error('Error opening database:', err.message);
  } else {
    console.log('Connected to SQLite database at:', DB_PATH);
  }
});

// Initialize database with tables
db.serialize(() => {
  // Create users table
  db.run(`CREATE TABLE IF NOT EXISTS users (
    userid INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL,
    is_admin INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`, (err) => {
    if (err) console.error('Error creating users table:', err);
    else {
      console.log('Users table ready');
      // Insert sample users if they don't exist
      db.get('SELECT COUNT(*) as count FROM users', (err, row) => {
        if (err) {
          console.error('Error checking users:', err);
          return;
        }
        if (!row || row.count === 0) {
          // Insert admin user
          const adminPassword = bcrypt.hashSync('admin123456', 10);
          db.run(
            'INSERT INTO users (email, password, is_admin) VALUES (?, ?, 1)',
            [
              'admin@example.com',
              adminPassword
            ],
            (err) => {
              if (err) console.error('Error inserting admin user:', err);
              else console.log('Admin user inserted');
            }
          );

          // Insert normal user
          const userPassword = bcrypt.hashSync('user123456', 10);
          db.run(
            'INSERT INTO users (email, password, is_admin) VALUES (?, ?, 0)',
            [
              'user@example.com',
              userPassword
            ],
            (err) => {
              if (err) console.error('Error inserting normal user:', err);
              else console.log('Normal user inserted');
            }
          );
        }
      });
    }
  });

  // Create categories table
  db.run(`CREATE TABLE IF NOT EXISTS categories (
    catid INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE
  )`, (err) => {
    if (err) console.error('Error creating categories table:', err);
    else console.log('Categories table ready');
  });

  // Create products table
  db.run(`CREATE TABLE IF NOT EXISTS products (
    pid INTEGER PRIMARY KEY AUTOINCREMENT,
    catid INTEGER NOT NULL,
    name TEXT NOT NULL,
    price REAL NOT NULL,
    description TEXT,
    image_url TEXT,
    thumbnail_url TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(catid) REFERENCES categories(catid) ON DELETE CASCADE
  )`, (err) => {
    if (err) console.error('Error creating products table:', err);
    else console.log('Products table ready');
  });

  // Create orders table
  db.run(`CREATE TABLE IF NOT EXISTS orders (
    order_id INTEGER PRIMARY KEY AUTOINCREMENT,
    userid INTEGER,
    order_digest TEXT NOT NULL,
    order_status TEXT DEFAULT 'pending',
    currency TEXT DEFAULT 'usd',
    total_price REAL NOT NULL,
    voucher_code TEXT,
    stripe_session_id TEXT,
    stripe_payment_intent_id TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    completed_at DATETIME,
    FOREIGN KEY(userid) REFERENCES users(userid)
  )`, (err) => {
    if (err) console.error('Error creating orders table:', err);
    else console.log('Orders table ready');
  });

  // Ensure voucher_code column exists for orders table when upgrading schema
  db.all("PRAGMA table_info(orders)", (err, columns) => {
    if (!err && columns && !columns.some(col => col.name === 'voucher_code')) {
      db.run('ALTER TABLE orders ADD COLUMN voucher_code TEXT', (alterErr) => {
        if (alterErr) console.error('Error adding voucher_code column to orders:', alterErr);
        else console.log('Added voucher_code column to orders table');
      });
    }
  });

  // Create order_items table
  db.run(`CREATE TABLE IF NOT EXISTS order_items (
    item_id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL,
    pid INTEGER NOT NULL,
    quantity INTEGER NOT NULL,
    price_at_purchase REAL NOT NULL,
    FOREIGN KEY(order_id) REFERENCES orders(order_id),
    FOREIGN KEY(pid) REFERENCES products(pid)
  )`, (err) => {
    if (err) console.error('Error creating order_items table:', err);
    else console.log('Order_items table ready');
  });

  // Create vouchers table
  db.run(`CREATE TABLE IF NOT EXISTS vouchers (
    code TEXT PRIMARY KEY,
    discount_amount REAL NOT NULL,
    quota INTEGER NOT NULL DEFAULT 0,
    used_count INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`, (err) => {
    if (err) console.error('Error creating vouchers table:', err);
    else console.log('Vouchers table ready');
  });

  // Insert sample data
  db.get(`SELECT COUNT(*) as count FROM categories`, (err, row) => {
    if (err) {
      console.error('Error checking categories:', err);
      return;
    }
    
    if (!row || row.count === 0) {
      // Insert categories
      db.run(`INSERT INTO categories (name) VALUES ('Gaming')`, (err) => {
        if (err) console.error('Error inserting Gaming category:', err);
        else console.log('Gaming category inserted');
      });

      db.run(`INSERT INTO categories (name) VALUES ('Food')`, (err) => {
        if (err) console.error('Error inserting Food category:', err);
        else console.log('Food category inserted');
      });

      // Insert products for Gaming category (catid = 1)
      db.run(`INSERT INTO products (catid, name, price, description, image_url, thumbnail_url) 
              VALUES (1, 'Gaming Controller', 29.99, 'Professional gaming controller with responsive controls and ergonomic design.', '/images/controller.jpg', '/images/controller.jpg')`, (err) => {
        if (err) console.error('Error inserting controller:', err);
        else console.log('Gaming Controller inserted');
      });

      db.run(`INSERT INTO products (catid, name, price, description, image_url, thumbnail_url) 
              VALUES (1, 'Gaming Keyboard', 79.99, 'Mechanical gaming keyboard with RGB lighting and programmable keys.', '/images/keyboard.jpg', '/images/keyboard.jpg')`, (err) => {
        if (err) console.error('Error inserting keyboard:', err);
        else console.log('Gaming Keyboard inserted');
      });

      db.run(`INSERT INTO products (catid, name, price, description, image_url, thumbnail_url) 
              VALUES (1, 'Gaming Glasses', 49.99, 'Blue light blocking gaming glasses to reduce eye strain during long gaming sessions.', '/images/glasses.jpg', '/images/glasses.jpg')`, (err) => {
        if (err) console.error('Error inserting glasses:', err);
        else console.log('Gaming Glasses inserted');
      });

      // Insert products for Food category (catid = 2)
      db.run(`INSERT INTO products (catid, name, price, description, image_url, thumbnail_url) 
              VALUES (2, 'Basic White Bread', 3.30, 'Simply delicious, just buy it!', '/images/bread.jpg', '/images/bread.jpg')`, (err) => {
        if (err) console.error('Error inserting bread:', err);
        else console.log('Basic White Bread inserted');
      });

      db.run(`INSERT INTO products (catid, name, price, description, image_url, thumbnail_url) 
              VALUES (2, 'Fresh Beef', 10.00, 'Expensive beef, buy or it is your loss!', '/images/Beef.jpg.webp', '/images/Beef.jpg.webp')`, (err) => {
        if (err) console.error('Error inserting beef:', err);
        else console.log('Fresh Beef inserted');
      });

      // Insert sample vouchers
      db.run(`INSERT OR IGNORE INTO vouchers (code, discount_amount, quota) VALUES ('EASTER12', 5.00, 20)`, (err) => {
        if (err) console.error('Error inserting EASTER12 voucher:', err);
        else console.log('EASTER12 voucher inserted');
      });

      db.run(`INSERT OR IGNORE INTO vouchers (code, discount_amount, quota) VALUES ('WELCOME5', 5.00, 50)`, (err) => {
        if (err) console.error('Error inserting WELCOME5 voucher:', err);
        else console.log('WELCOME5 voucher inserted');
      });
    }
  });
});

module.exports = db;
