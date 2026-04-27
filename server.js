const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const stripe = require('stripe')('sk_test_51THGX6Cx3fgpTcnQvktIBx6phvvrUEQ13vvHgQfbLLDSpPJFf1tcBEo3AUIvbchLn1krvFUNEJKuFE9Pkx6rtom500XfhsAM46'); // Test secret key
const db = require('./db');
const { body, validationResult, query } = require('express-validator');

const app = express();
const PORT = 4000;

// ==================== SECURITY MIDDLEWARE ====================

// Set security headers (HELMET)
app.use(helmet());

// Set Content Security Policy header
const codespacesOrigin = `https://${process.env.CODESPACE_NAME}-${PORT}.app.github.dev`;

app.use(
  helmet.contentSecurityPolicy({
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://js.stripe.com", "https://cdn.jsdelivr.net"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://cdn.jsdelivr.net"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'", codespacesOrigin, "https://api.stripe.com", "https://cdn.jsdelivr.net"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      frameSrc: ["'self'", "https://js.stripe.com"],
    },
  })
);

// Set additional security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  next();
});

// ==================== STANDARD MIDDLEWARE ====================
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public'))); // Serve static files from public folder

// ==================== SESSION & CSRF MANAGEMENT ====================

// Store active sessions and CSRF tokens in memory (in production, use Redis or database)
const activeSessions = new Map();
const csrfTokens = new Map();

// Generate secure session ID
function generateSessionId() {
  return uuidv4();
}

// Generate secure CSRF token
function generateCsrfToken() {
  return uuidv4();
}

// Middleware to attach CSRF token to request for forms
app.use((req, res, next) => {
  // Generate new CSRF token for each request if not already set
  if (!req.cookies.csrfToken) {
    const csrfToken = generateCsrfToken();
    csrfTokens.set(csrfToken, Date.now());
    res.cookie('csrfToken', csrfToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 1000 * 60 * 60 // 1 hour
    });
  }
  next();
});

// Middleware to verify CSRF token
function verifyCsrfToken(req, res, next) {
  const csrfToken = req.body.csrfToken || req.headers['x-csrf-token'];
  const cookieCsrfToken = req.cookies.csrfToken;

  if (!csrfToken || !cookieCsrfToken || csrfToken !== cookieCsrfToken) {
    return res.status(403).json({ error: 'CSRF token validation failed' });
  }

  // Clean up old CSRF tokens (older than 2 hours)
  const now = Date.now();
  for (const [token, timestamp] of csrfTokens.entries()) {
    if (now - timestamp > 1000 * 60 * 60 * 2) {
      csrfTokens.delete(token);
    }
  }

  next();
}

// Middleware to check authentication from cookies
function checkAuth(req, res, next) {
  const sessionId = req.cookies.sessionId;

  if (!sessionId || !activeSessions.has(sessionId)) {
    req.user = null;
    return next();
  }

  // Check if session is expired
  const session = activeSessions.get(sessionId);
  if (Date.now() > session.expiresAt) {
    activeSessions.delete(sessionId);
    res.clearCookie('sessionId', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict'
    });
    req.user = null;
    return next();
  }

  req.user = session.user;
  next();
}

app.use(checkAuth);

// Middleware to require authentication
function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required. Please login.' });
  }
  next();
}

// Middleware to require admin role
function requireAdmin(req, res, next) {
  if (!req.user || !req.user.is_admin) {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  next();
}

// ==================== UPLOADS CONFIGURATION ====================

// Create uploads directory if it doesn't exist
const uploadsDir = path.join(__dirname, 'uploads');
const thumbsDir = path.join(uploadsDir, 'thumbnails');

if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}
if (!fs.existsSync(thumbsDir)) {
  fs.mkdirSync(thumbsDir, { recursive: true });
}

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, Date.now() + ext);
  }
});

const fileFilter = (req, file, cb) => {
  const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  if (allowedMimes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('Invalid file type. Only JPEG, PNG, WebP, and GIF are allowed.'));
  }
};

const upload = multer({
  storage: storage,
  fileFilter: fileFilter,
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB limit
});

// ==================== AUTHENTICATION API ROUTES ====================

// Login route
app.post('/api/auth/login',
  body('email').trim().isEmail().normalizeEmail(),
  body('password').trim().isLength({ min: 1, max: 100 }),
  verifyCsrfToken,
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Invalid email or password format' });
    }

    const { email, password } = req.body;

    db.get('SELECT userid, email, password, is_admin FROM users WHERE email = ?', [email], async (err, user) => {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }

      if (!user) {
        // Return generic error to prevent email enumeration
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      try {
        // Compare password with hash
        const passwordMatch = await bcrypt.compare(password, user.password);

        if (!passwordMatch) {
          return res.status(401).json({ error: 'Invalid email or password' });
        }

        // Generate secure session ID
        const sessionId = generateSessionId();
        const expiresAt = Date.now() + (3 * 24 * 60 * 60 * 1000); // 3 days

        // Store session
        activeSessions.set(sessionId, {
          user: {
            userid: user.userid,
            email: user.email,
            is_admin: user.is_admin
          },
          expiresAt: expiresAt
        });

        // Set secure session cookie
        res.cookie('sessionId', sessionId, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'strict',
          maxAge: 3 * 24 * 60 * 60 * 1000 // 3 days
        });

        const redirect = user.is_admin ? '/admin.html' : '/index.html';

        res.json({
          message: 'Login successful',
          user: {
            userid: user.userid,
            email: user.email,
            is_admin: user.is_admin
          },
          redirect: redirect
        });
      } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ error: 'An error occurred during login' });
      }
    });
  }
);

// Register route
app.post('/api/auth/register',
  body('email').trim().isEmail().normalizeEmail(),
  body('password').trim().isLength({ min: 8, max: 100 }),
  body('passwordConfirm').trim().isLength({ min: 8, max: 100 }),
  verifyCsrfToken,
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Invalid input. Password must be at least 8 characters.' });
    }

    const { email, password, passwordConfirm } = req.body;

    // Validate password strength
    if (!/[A-Z]/.test(password) || !/[0-9]/.test(password)) {
      return res.status(400).json({ error: 'Password must contain at least one uppercase letter and one number' });
    }

    if (password !== passwordConfirm) {
      return res.status(400).json({ error: 'Passwords do not match' });
    }

    try {
      // Hash password (salt rounds: 10)
      const hashedPassword = await bcrypt.hash(password, 10);

      // Insert new user
      db.run(
        'INSERT INTO users (email, password, is_admin) VALUES (?, ?, 0)',
        [email, hashedPassword],
        function(err) {
          if (err) {
            if (err.message.includes('UNIQUE constraint failed')) {
              return res.status(400).json({ error: 'Email is already registered' });
            }
            console.error('Registration error:', err);
            return res.status(500).json({ error: 'An error occurred during registration' });
          }

          res.json({
            message: 'Registration successful. Please login.',
            userid: this.lastID,
            email: email
          });
        }
      );
    } catch (error) {
      console.error('Registration error:', error);
      res.status(500).json({ error: 'An error occurred during registration' });
    }
  }
);

// Logout route
app.post('/api/auth/logout', requireAuth, (req, res) => {
  const sessionId = req.cookies.sessionId;

  if (sessionId) {
    activeSessions.delete(sessionId);
  }

  res.clearCookie('sessionId', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict'
  });

  res.json({ message: 'Logout successful' });
});

// Change password route
app.post('/api/auth/change-password',
  requireAuth,
  body('currentPassword').trim().isLength({ min: 1, max: 100 }),
  body('newPassword').trim().isLength({ min: 8, max: 100 }),
  body('newPasswordConfirm').trim().isLength({ min: 8, max: 100 }),
  verifyCsrfToken,
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Invalid input' });
    }

    const { currentPassword, newPassword, newPasswordConfirm } = req.body;

    if (newPassword !== newPasswordConfirm) {
      return res.status(400).json({ error: 'New passwords do not match' });
    }

    // Validate new password strength
    if (!/[A-Z]/.test(newPassword) || !/[0-9]/.test(newPassword)) {
      return res.status(400).json({ error: 'New password must contain at least one uppercase letter and one number' });
    }

    db.get('SELECT password FROM users WHERE userid = ?', [req.user.userid], async (err, user) => {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }

      if (!user) {
        return res.status(401).json({ error: 'User not found' });
      }

      try {
        // Verify current password
        const passwordMatch = await bcrypt.compare(currentPassword, user.password);

        if (!passwordMatch) {
          return res.status(401).json({ error: 'Current password is incorrect' });
        }

        // Hash new password
        const hashedPassword = await bcrypt.hash(newPassword, 10);

        // Update password
        db.run(
          'UPDATE users SET password = ? WHERE userid = ?',
          [hashedPassword, req.user.userid],
          (err) => {
            if (err) {
              console.error('Password change error:', err);
              return res.status(500).json({ error: 'An error occurred while changing password' });
            }

            // Clear all sessions for this user (force re-login)
            const sessionId = req.cookies.sessionId;
            if (sessionId) {
              activeSessions.delete(sessionId);
            }

            res.clearCookie('sessionId', {
              httpOnly: true,
              secure: process.env.NODE_ENV === 'production',
              sameSite: 'strict'
            });

            res.json({
              message: 'Password changed successfully. Please login again.',
              redirect: '/login.html'
            });
          }
        );
      } catch (error) {
        console.error('Password change error:', error);
        res.status(500).json({ error: 'An error occurred while changing password' });
      }
    });
  }
);

// Get current user info
app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({
    user: req.user
  });
});

// Get CSRF token for frontend
app.get('/api/auth/csrf-token', (req, res) => {
  let csrfToken = req.cookies.csrfToken;

  if (!csrfToken) {
    csrfToken = uuidv4();
    csrfTokens.set(csrfToken, Date.now());

    res.cookie('csrfToken', csrfToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 1000 * 60 * 60
    });
  }

  // FIX: pad the JSON so Codespaces proxy does not truncate it
  res.json({
    csrfToken,
    _pad: "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
  });
});




// ==================== CATEGORIES API ====================

// Get all categories
app.get('/api/categories', (req, res) => {
  db.all('SELECT * FROM categories ORDER BY name ASC', (err, rows) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    res.json(rows || []);
  });
});

// Get single category
app.get('/api/categories/:catid',
  query('catid').isInt(),
  (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Invalid category ID' });
    }

    const { catid } = req.params;
    db.get('SELECT * FROM categories WHERE catid = ?', [catid], (err, row) => {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }
      if (!row) {
        return res.status(404).json({ error: 'Category not found' });
      }
      res.json(row);
    });
  }
);

// Create category (admin only)
app.post('/api/categories',
  requireAdmin,
  body('name').trim().isLength({ min: 1, max: 100 }).escape(),
  verifyCsrfToken,
  (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Invalid category name' });
    }

    const { name } = req.body;
    db.run('INSERT INTO categories (name) VALUES (?)', [name], function(err) {
      if (err) {
        if (err.message.includes('UNIQUE constraint failed')) {
          return res.status(400).json({ error: 'Category name already exists' });
        }
        return res.status(500).json({ error: 'Database error' });
      }
      res.json({ catid: this.lastID, name });
    });
  }
);

// Update category (admin only)
app.put('/api/categories/:catid',
  requireAdmin,
  body('name').trim().isLength({ min: 1, max: 100 }).escape(),
  verifyCsrfToken,
  (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Invalid category name' });
    }

    const { catid } = req.params;
    const { name } = req.body;
    
    db.run('UPDATE categories SET name = ? WHERE catid = ?', [name, catid], function(err) {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }
      if (this.changes === 0) {
        return res.status(404).json({ error: 'Category not found' });
      }
      res.json({ catid, name });
    });
  }
);

// Delete category (admin only)
app.delete('/api/categories/:catid',
  requireAdmin,
  verifyCsrfToken,
  (req, res) => {
    const { catid } = req.params;
    
    db.run('DELETE FROM categories WHERE catid = ?', [catid], function(err) {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }
      if (this.changes === 0) {
        return res.status(404).json({ error: 'Category not found' });
      }
      res.json({ message: 'Category deleted successfully' });
    });
  }
);

// ==================== PRODUCTS API ====================

// Get all products (with optional category filter)
app.get('/api/products',
  query('catid').optional().isInt(),
  (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Invalid category ID' });
    }

    const { catid } = req.query;
    let sqlQuery = 'SELECT * FROM products';
    const params = [];

    if (catid) {
      sqlQuery += ' WHERE catid = ?';
      params.push(catid);
    }

    sqlQuery += ' ORDER BY created_at DESC';

    db.all(sqlQuery, params, (err, rows) => {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }
      res.json(rows || []);
    });
  }
);

// Get single product
app.get('/api/products/:pid', (req, res) => {
  const { pid } = req.params;
  db.get('SELECT * FROM products WHERE pid = ?', [pid], (err, row) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    if (!row) {
      return res.status(404).json({ error: 'Product not found' });
    }
    res.json(row);
  });
});

// Create product (admin only)
app.post('/api/products',
  requireAdmin,
  upload.single('image'),
  body('catid').isInt(),
  body('name').trim().isLength({ min: 1, max: 255 }).escape(),
  body('price').isFloat({ min: 0 }),
  body('description').trim().isLength({ max: 2000 }).escape(),
  verifyCsrfToken,
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      if (req.file) {
        fs.unlink(req.file.path, err => {
          if (err) console.error('Error deleting file:', err);
        });
      }
      return res.status(400).json({ error: 'Invalid product data' });
    }

    const { catid, name, price, description } = req.body;

    // Verify category exists
    db.get('SELECT catid FROM categories WHERE catid = ?', [catid], async (err, cat) => {
      if (err) {
        if (req.file) fs.unlinkSync(req.file.path);
        return res.status(500).json({ error: 'Database error' });
      }
      if (!cat) {
        if (req.file) fs.unlinkSync(req.file.path);
        return res.status(400).json({ error: 'Invalid category ID' });
      }

      // Insert product
      db.run(
        'INSERT INTO products (catid, name, price, description) VALUES (?, ?, ?, ?)',
        [catid, name, price, description],
        async function(err) {
          if (err) {
            if (req.file) fs.unlinkSync(req.file.path);
            return res.status(500).json({ error: 'Database error' });
          }

          const pid = this.lastID;

          // Process image if uploaded
          if (req.file) {
            try {
              const ext = path.extname(req.file.originalname).toLowerCase();
              const fullImageName = `product_${pid}${ext}`;
              const thumbImageName = `product_${pid}_thumb${ext}`;
              
              const fullImagePath = path.join(uploadsDir, fullImageName);
              const thumbImagePath = path.join(thumbsDir, thumbImageName);

              // Resize and save full image
              await sharp(req.file.path)
                .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
                .toFile(fullImagePath);

              // Create thumbnail
              await sharp(req.file.path)
                .resize(300, 300, { fit: 'inside', withoutEnlargement: true })
                .toFile(thumbImagePath);

              fs.unlinkSync(req.file.path);

              const imageUrl = `/uploads/${fullImageName}`;
              const thumbnailUrl = `/uploads/thumbnails/${thumbImageName}`;

              // Update product with image URLs
              db.run(
                'UPDATE products SET image_url = ?, thumbnail_url = ? WHERE pid = ?',
                [imageUrl, thumbnailUrl, pid],
                (err) => {
                  if (err) {
                    return res.status(500).json({ error: 'Database error' });
                  }
                  res.json({ pid, catid, name, price, description, image_url: imageUrl, thumbnail_url: thumbnailUrl });
                }
              );
            } catch (imageErr) {
              if (fs.existsSync(req.file.path)) {
                fs.unlinkSync(req.file.path);
              }
              return res.status(500).json({ error: 'Error processing image' });
            }
          } else {
            res.json({ pid, catid, name, price, description, image_url: null, thumbnail_url: null });
          }
        }
      );
    });
  }
);

// Update product (admin only)
app.put('/api/products/:pid',
  requireAdmin,
  upload.single('image'),
  body('catid').isInt(),
  body('name').trim().isLength({ min: 1, max: 255 }).escape(),
  body('price').isFloat({ min: 0 }),
  body('description').trim().isLength({ max: 2000 }).escape(),
  verifyCsrfToken,
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      if (req.file) fs.unlinkSync(req.file.path);
      return res.status(400).json({ error: 'Invalid product data' });
    }

    const { pid } = req.params;
    const { catid, name, price, description } = req.body;

    // Verify product exists
    db.get('SELECT * FROM products WHERE pid = ?', [pid], async (err, product) => {
      if (err) {
        if (req.file) fs.unlinkSync(req.file.path);
        return res.status(500).json({ error: 'Database error' });
      }
      if (!product) {
        if (req.file) fs.unlinkSync(req.file.path);
        return res.status(404).json({ error: 'Product not found' });
      }

      // Verify category exists
      db.get('SELECT catid FROM categories WHERE catid = ?', [catid], async (err, cat) => {
        if (err) {
          if (req.file) fs.unlinkSync(req.file.path);
          return res.status(500).json({ error: 'Database error' });
        }
        if (!cat) {
          if (req.file) fs.unlinkSync(req.file.path);
          return res.status(400).json({ error: 'Invalid category ID' });
        }

        let imageUrl = product.image_url;
        let thumbnailUrl = product.thumbnail_url;

        // Process new image if uploaded
        if (req.file) {
          try {
            // Delete old images if they exist
            if (product.image_url) {
              const oldImagePath = path.join(__dirname, product.image_url);
              if (fs.existsSync(oldImagePath)) fs.unlinkSync(oldImagePath);
            }
            if (product.thumbnail_url) {
              const oldThumbPath = path.join(__dirname, product.thumbnail_url);
              if (fs.existsSync(oldThumbPath)) fs.unlinkSync(oldThumbPath);
            }

            const ext = path.extname(req.file.originalname).toLowerCase();
            const fullImageName = `product_${pid}${ext}`;
            const thumbImageName = `product_${pid}_thumb${ext}`;
            
            const fullImagePath = path.join(uploadsDir, fullImageName);
            const thumbImagePath = path.join(thumbsDir, thumbImageName);

            // Resize and save full image
            await sharp(req.file.path)
              .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
              .toFile(fullImagePath);

            // Create thumbnail
            await sharp(req.file.path)
              .resize(300, 300, { fit: 'inside', withoutEnlargement: true })
              .toFile(thumbImagePath);

            fs.unlinkSync(req.file.path);

            imageUrl = `/uploads/${fullImageName}`;
            thumbnailUrl = `/uploads/thumbnails/${thumbImageName}`;
          } catch (imageErr) {
            if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
            return res.status(500).json({ error: 'Error processing image' });
          }
        }

        // Update product
        db.run(
          'UPDATE products SET catid = ?, name = ?, price = ?, description = ?, image_url = ?, thumbnail_url = ? WHERE pid = ?',
          [catid, name, price, description, imageUrl, thumbnailUrl, pid],
          (err) => {
            if (err) {
              return res.status(500).json({ error: 'Database error' });
            }
            res.json({ pid, catid, name, price, description, image_url: imageUrl, thumbnail_url: thumbnailUrl });
          }
        );
      });
    });
  }
);

// Delete product (admin only)
app.delete('/api/products/:pid',
  requireAdmin,
  verifyCsrfToken,
  (req, res) => {
    const { pid } = req.params;

    db.get('SELECT * FROM products WHERE pid = ?', [pid], (err, product) => {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }
      if (!product) {
        return res.status(404).json({ error: 'Product not found' });
      }

      // Delete images
      if (product.image_url) {
        const imagePath = path.join(__dirname, product.image_url);
        if (fs.existsSync(imagePath)) {
          fs.unlinkSync(imagePath);
        }
      }
      if (product.thumbnail_url) {
        const thumbPath = path.join(__dirname, product.thumbnail_url);
        if (fs.existsSync(thumbPath)) {
          fs.unlinkSync(thumbPath);
        }
      }

      // Delete from database
      db.run('DELETE FROM products WHERE pid = ?', [pid], function(err) {
        if (err) {
          return res.status(500).json({ error: 'Database error' });
        }
        res.json({ message: 'Product deleted successfully' });
      });
    });
  }
);

// Create order and checkout session with order digest
app.post('/api/checkout',
  requireAuth,
  async (req, res) => {
    const { items, returnUrl } = req.body;
    const userid = req.user.userid;

    if (!items || items.length === 0) {
      return res.status(400).json({ error: 'No items in cart' });
    }

    try {
      // Verify all products exist and get current prices
      const verifiedItems = [];
      let totalPrice = 0;

      for (const item of items) {
        const product = await new Promise((resolve, reject) => {
          db.get('SELECT * FROM products WHERE pid = ?', [item.pid], (err, row) => {
            if (err) reject(err);
            else resolve(row);
          });
        });

        if (!product) {
          return res.status(400).json({ error: `Product ${item.pid} not found` });
        }

        if (item.qty <= 0) {
          return res.status(400).json({ error: `Invalid quantity for product ${item.pid}` });
        }

        verifiedItems.push({
          pid: product.pid,
          qty: item.qty,
          price: product.price
        });

        totalPrice += product.price * item.qty;
      }

      // Generate order digest
      const currency = 'usd';
      const merchantEmail = 'merchant@example.com';
      const salt = crypto.randomBytes(16).toString('hex');

      let digestString = `${currency}|${merchantEmail}|${salt}`;
      verifiedItems.forEach(item => {
        digestString += `|${item.pid}:${item.qty}:${item.price}`;
      });
      digestString += `|${totalPrice.toFixed(2)}`;

      const orderDigest = crypto.createHash('sha256').update(digestString).digest('hex');

      // Store order in database
      const orderId = await new Promise((resolve, reject) => {
        db.run(
          'INSERT INTO orders (userid, order_digest, order_status, currency, total_price) VALUES (?, ?, ?, ?, ?)',
          [userid, orderDigest, 'pending', currency, totalPrice],
          function(err) {
            if (err) reject(err);
            else resolve(this.lastID);
          }
        );
      });

      // Store order items
      for (const item of verifiedItems) {
        await new Promise((resolve, reject) => {
          db.run(
            'INSERT INTO order_items (order_id, pid, quantity, price_at_purchase) VALUES (?, ?, ?, ?)',
            [orderId, item.pid, item.qty, item.price],
            (err) => {
              if (err) reject(err);
              else resolve();
            }
          );
        });
      }

      // Create Stripe session
      const lineItems = verifiedItems.map(item => ({
        price_data: {
          currency: 'usd',
          product_data: {
            name: `Product ID ${item.pid}`,
          },
          unit_amount: Math.round(item.price * 100),
        },
        quantity: item.qty,
      }));

      const origin = returnUrl || req.headers.origin || `${req.protocol}://${req.get('host')}`;

      const session = await stripe.checkout.sessions.create({
        payment_method_types: ['card'],
        line_items: lineItems,
        mode: 'payment',
        success_url: `${origin}/success.html`,
        cancel_url: `${origin}/payment.html`,
        metadata: {
          order_id: orderId,
          order_digest: orderDigest,
          userid: userid
        }
      });

      // Update session with Stripe session ID
      db.run(
        'UPDATE orders SET stripe_session_id = ? WHERE order_id = ?',
        [session.id, orderId]
      );

      res.json({ 
        url: session.url,
        order_id: orderId,
        order_digest: orderDigest
      });
    } catch (err) {
      console.error('Checkout error:', err);
      res.status(500).json({ error: err.message });
    }
  }
);

// Stripe webhook endpoint
app.post('/webhook/stripe', async (req, res) => {
  const event = req.body;

  try {
    switch (event.type) {
      case 'payment_intent.succeeded':
        const paymentIntent = event.data.object;
        const sessionQuery = await new Promise((resolve, reject) => {
          db.get(
            'SELECT * FROM orders WHERE stripe_session_id = ?',
            [paymentIntent.id],
            (err, row) => {
              if (err) reject(err);
              else resolve(row);
            }
          );
        });

        if (sessionQuery) {
          // Update order status
          db.run(
            'UPDATE orders SET order_status = ?, stripe_payment_intent_id = ?, completed_at = CURRENT_TIMESTAMP WHERE order_id = ?',
            ['completed', paymentIntent.id, sessionQuery.order_id]
          );
          console.log('Order completed:', sessionQuery.order_id);
        }
        break;

      case 'payment_intent.payment_failed':
        const failedIntent = event.data.object;
        const failedSession = await new Promise((resolve, reject) => {
          db.get(
            'SELECT * FROM orders WHERE stripe_session_id = ?',
            [failedIntent.id],
            (err, row) => {
              if (err) reject(err);
              else resolve(row);
            }
          );
        });

        if (failedSession) {
          db.run(
            'UPDATE orders SET order_status = ? WHERE order_id = ?',
            ['failed', failedSession.order_id]
          );
          console.log('Order failed:', failedSession.order_id);
        }
        break;
    }

    res.json({ received: true });
  } catch (err) {
    console.error('Webhook error:', err);
    res.status(400).json({ error: err.message });
  }
});

// Get user order history (last 5 orders)
app.get('/api/orders/history',
  requireAuth,
  (req, res) => {
    const userid = req.user.userid;

    db.all(
      'SELECT * FROM orders WHERE userid = ? ORDER BY created_at DESC LIMIT 5',
      [userid],
      (err, orders) => {
        if (err) {
          return res.status(500).json({ error: 'Database error' });
        }

        // Fetch items for each order
        const ordersWithItems = orders.map(order => {
          return new Promise((resolve, reject) => {
            db.all(
              'SELECT oi.*, p.name FROM order_items oi LEFT JOIN products p ON oi.pid = p.pid WHERE oi.order_id = ?',
              [order.order_id],
              (err, items) => {
                if (err) reject(err);
                else resolve({ ...order, items });
              }
            );
          });
        });

        Promise.all(ordersWithItems).then(results => {
          res.json(results);
        }).catch(err => {
          console.error('Error fetching order items:', err);
          res.status(500).json({ error: 'Database error' });
        });
      }
    );
  }
);

// Get all orders for admin
app.get('/api/orders/all',
  requireAdmin,
  (req, res) => {
    db.all(
      'SELECT o.*, u.email FROM orders o LEFT JOIN users u ON o.userid = u.userid ORDER BY o.created_at DESC',
      (err, orders) => {
        if (err) {
          return res.status(500).json({ error: 'Database error' });
        }

        // Fetch items for each order
        const ordersWithItems = orders.map(order => {
          return new Promise((resolve, reject) => {
            db.all(
              'SELECT oi.*, p.name FROM order_items oi LEFT JOIN products p ON oi.pid = p.pid WHERE oi.order_id = ?',
              [order.order_id],
              (err, items) => {
                if (err) reject(err);
                else resolve({ ...order, items });
              }
            );
          });
        });

        Promise.all(ordersWithItems).then(results => {
          res.json(results);
        }).catch(err => {
          console.error('Error fetching order items:', err);
          res.status(500).json({ error: 'Database error' });
        });
      }
    );
  }
);

// Legacy Stripe checkout session endpoint (keeping for compatibility)
app.post('/create-checkout-session', (req, res) => {
  const { items, returnUrl } = req.body;

  if (!items || items.length === 0) {
    return res.status(400).json({ error: 'No items in cart' });
  }

  const lineItems = items.map(item => ({
    price_data: {
      currency: 'usd',
      product_data: {
        name: item.name,
      },
      unit_amount: Math.round(item.price * 100),
    },
    quantity: item.qty,
  }));

  const origin = returnUrl || req.headers.origin || `${req.protocol}://${req.get('host')}`;
  console.log('Stripe redirect origin:', origin);

  stripe.checkout.sessions.create({
    payment_method_types: ['card'],
    line_items: lineItems,
    mode: 'payment',
    success_url: `${origin}/success.html`,
    cancel_url: `${origin}/payment.html`,
  }).then(session => {
    res.json({ url: session.url });
  }).catch(err => {
    console.error('Stripe error:', err);
    res.status(500).json({ error: err.message });
  });
});

// ==================== ERROR HANDLER ====================
app.use((err, req, res, next) => {
  console.error(err);
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'File too large. Maximum size is 10MB.' });
    }
  }
  res.status(500).json({ error: 'An error occurred' });
});

// Start server
app.listen(PORT, '0.0.0.0', () => { 
  console.log(`Server running at http://localhost:${PORT}`); 
});


