# Warban — Warung Masakan Banjar

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)
![Express](https://img.shields.io/badge/Express-5.1-000000?logo=express&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-WAL%20%2B%20Sequelize-003B57?logo=sqlite&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-blue.svg)

A full-stack e-commerce and restaurant web application for **Warban (Warung Masakan Banjar)** in Banjarmasin, South Kalimantan. It pairs an Indonesian-language customer storefront with an Express 5 REST API, SQLite persistence, role-based access control (RBAC), and an admin operations & analytics dashboard.

> **Language:** The customer-facing UI and API validation messages are in Indonesian (`<html lang="id">`).

---

## Table of Contents

- [Features](#features)
- [Tech Stack](#tech-stack)
- [Project Structure](#project-structure)
- [Getting Started](#getting-started)
- [Available Scripts](#available-scripts)
- [API Overview](#api-overview)
- [Testing](#testing)
- [Credits & License](#credits--license)

---

## Features

### Customer Storefront (`index.html`)
- **Dynamic Menu Catalog** loaded from the backend API with category filtering (`utama`, `ikan`, `nasi`, `kuah`, `kue`), live search, and trending search tags
- **Menu Detail Modal** displaying pricing, discounts, ratings, calories, preparation time, tags, and quantity selection
- **Shopping Cart & Server-Validated Checkout** with promo code validation, automatic delivery fee calculation, honeypot bot protection, and WhatsApp order confirmation links
- **Order Tracking** by order code and matching phone number
- **Table Reservations** with real-time slot availability (`09:00–21:00` WITA in 30-minute intervals) and overlapping capacity checks
- **Customer Reviews & Newsletter** with review moderation and idempotent newsletter subscriptions
- **Responsive UI** featuring a gallery lightbox, testimonial slider, promo countdown timer, and scroll animations

### Authentication & RBAC (`login.html`)
- **Session-Based Authentication** using `scrypt` password hashing with per-user random salts and `HttpOnly` SHA-256 session cookies
- **Role-Based Access Control** (`user` and `admin` roles) protecting storefront pages, API routes, and admin endpoints
- **Rate Limiting** on authentication and public write endpoints (bypassed in `development` / test mode)

### Admin Dashboard & Analytics (`admin.html`)
- **Operations Management**: Full CRUD for menu items and promos, order status workflow transitions (with automatic promo quota restoration on cancellation), reservation status management, review moderation, subscriber list, user role management, and store settings
- **E-Commerce KPI & Funnel Analytics**: Tracks `page_view`, `view_item`, `add_to_cart`, `begin_checkout`, and `purchase` events to compute **CVR**, **AOV**, **CLV**, daily sales trends, top products, and top customers
- **ETL CSV Export**: One-click export of transaction data (`/api/admin/analytics/export.csv`) ready for Excel or Python/Pandas

### Performance & Reliability
- **SQLite with WAL Mode** (`better-sqlite3`) paired with **Sequelize ORM** models
- **Optional Redis Caching** for product listings (`REDIS_URL`) with graceful fallback when Redis is not configured
- **Database Backup & Restore** utility (`backend/src/backup.js`)
- **Security Hardening**: `helmet`, `compression`, `cors`, Zod schema validation, and parameterized queries

---

## Tech Stack

### Frontend
| Purpose | Technology |
|---|---|
| Layout & UI | Bootstrap 5.3, Custom CSS (`css/style.css`) |
| Behavior & API Integration | Vanilla JS (`js/main.js`, `js/warban-api.js`, `js/auth-client.js`), jQuery 3.7.1 |
| UI Plugins | AOS, Swiper 11, Magnific Popup 1.1 |
| Icons & Typography | Font Awesome 6, IcoMoon, Google Fonts (Playfair Display, Poppins, Dancing Script) |

### Backend
| Purpose | Technology |
|---|---|
| Runtime & Framework | Node.js (>= 20), Express 5.1 |
| Database & ORM | SQLite (`better-sqlite3`), Sequelize 6 |
| Caching (Optional) | Redis (`redis` v6) |
| Validation & Security | Zod 4, Helmet 8, CORS, Compression, `express-rate-limit` |
| Testing | Node.js built-in test runner (`node --test`) |

---

## Project Structure

```text
Warung-Banjar/
├── index.html                  # Main customer storefront
├── login.html                  # Authentication page (login & registration)
├── admin.html                  # Admin operations & analytics dashboard
├── css/                        # Stylesheets (Bootstrap, AOS, Swiper, Magnific Popup, custom)
├── js/
│   ├── main.js                 # Storefront UI interactions & animations
│   ├── warban-api.js           # Storefront API client, cart, checkout & tracking
│   ├── auth-client.js          # Login/registration & session redirect helpers
│   └── ...                     # Bundled vendor libraries
├── img/                        # Menu, category, gallery, chef, and testimonial assets
├── webfonts/                   # Local Font Awesome & IcoMoon font files
└── backend/
    ├── .env.example            # Environment variable template
    ├── package.json            # Dependencies & npm scripts
    ├── benchmark-cache.js      # Redis cache benchmark script
    ├── src/
    │   ├── app.js              # Express app, middleware & static file serving
    │   ├── server.js           # HTTP server entry point
    │   ├── auth.js             # scrypt hashing, sessions & RBAC middleware
    │   ├── config.js           # Environment configuration loader
    │   ├── db.js               # SQLite schema, migrations & settings
    │   ├── models.js           # Sequelize ORM models
    │   ├── product-cache.js    # Redis cache wrapper for menu queries
    │   ├── promo.js            # Promo validation & discount calculation
    │   ├── middleware.js       # Rate limiters, Zod validator & error handler
    │   ├── utils.js            # WITA date helpers, pagination & formatting
    │   ├── seed.js             # Initial menu, category & promo seeder
    │   ├── create-user.js      # CLI helper to create admin/user accounts
    │   ├── backup.js           # WAL-safe SQLite backup & restore utility
    │   └── routes/             # public, orders, reservations, engagement, admin
    └── test/                   # Automated API, auth, rate-limit & storage tests
```

---

## Getting Started

### Prerequisites
- **Node.js** `>= 20.0.0`
- **npm**
- *(Optional)* **Redis** if you want to enable product-list caching

### 1. Clone the repository
```bash
git clone https://github.com/arfnsan/Warung-Banjar.git
cd Warung-Banjar
```

### 2. Install backend dependencies
```bash
cd backend
npm install
```

### 3. Configure environment variables
Copy `backend/.env.example` to `backend/.env` and adjust values as needed:
```bash
cp .env.example .env
```

Key variables in `backend/.env`:
- `PORT` — Server port (default: `3000`)
- `NODE_ENV` — `development` or `production`
- `DB_PATH` — Path to SQLite database (default: `./data/warban.db`)
- `WHATSAPP_NUMBER` — Restaurant WhatsApp number for order confirmation links
- `CORS_ORIGINS` — Comma-separated allowed origins (leave empty when serving same-origin)
- `REDIS_URL` — Optional Redis connection string (empty disables cache)

### 4. Seed initial data & create an admin account
```bash
npm run seed
npm run create-user
```

### 5. Start the server
```bash
# Development (auto-reload)
npm run dev

# Production
npm start
```

Open `http://localhost:3000` in your browser. Authenticated admins can access the dashboard at `http://localhost:3000/admin.html`.

---

## Available Scripts

Run these commands inside the `backend/` directory:

| Command | Description |
|---|---|
| `npm start` | Start the Express server |
| `npm run dev` | Start the server with `--watch` auto-reload |
| `npm run seed` | Populate initial categories, menu items, and promos |
| `npm run create-user` | Create a new user or admin account via CLI |
| `npm test` | Run the full automated test suite |
| `npm run backup` | Run the WAL-safe database backup utility |
| `npm run benchmark:cache` | Benchmark menu query performance with/without cache |

---

## API Overview

All API routes are mounted under `/api`:

- **Auth (`/api/auth`)**: `POST /register`, `POST /login`, `POST /logout`, `GET /me`
- **Public (`/api`)**: `GET /menu`, `GET /menu/:idOrSlug`, `GET /categories`, `GET /promo/featured`, `GET /promo/validate`, `GET /settings`, `POST /track`
- **Orders (`/api/orders`)**: `POST /`, `GET /:code?phone=...`
- **Reservations (`/api/reservations`)**: `GET /availability?date=YYYY-MM-DD`, `POST /`
- **Engagement (`/api`)**: `GET /reviews`, `POST /reviews`, `POST /newsletter`
- **Admin (`/api/admin`, requires `admin` role)**:
  - `GET /stats`, `GET /analytics`, `GET /analytics/export.csv`
  - `GET /orders`, `GET /orders/:code`, `PATCH /orders/:code`
  - `GET /reservations`, `PATCH /reservations/:code`, `DELETE /reservations/:code`
  - `GET /reviews`, `PATCH /reviews/:id`, `DELETE /reviews/:id`
  - `GET /menu`, `POST /menu`, `PUT /menu/:id`, `PATCH /menu/:id/availability`, `DELETE /menu/:id`
  - `GET /promos`, `POST /promos`, `PUT /promos/:id`, `DELETE /promos/:id`
  - `GET /subscribers`, `GET /settings`, `PUT /settings`
  - `GET /users`, `PATCH /users/:id/role`, `DELETE /users/:id`

---

## Testing

The backend includes 39 automated tests covering menu filtering, promo validation, server-side order pricing, reservation slot concurrency, RBAC authentication, rate limiting, and SQLite WAL backup/restore:

```bash
cd backend
npm test
```

---

## Credits & License

- **Repository Owner:** [@arfnsan](https://github.com/arfnsan)
- **Original Frontend Template Author:** Sarab
- **Backend License:** MIT (`backend/package.json`)
- **Third-Party Libraries:** Bootstrap, jQuery, AOS, Swiper, Magnific Popup, Express, Better-SQLite3, Sequelize, Zod. *(Note: the bundled `css/all.min.css` is Font Awesome Pro 6.0.0; replace with Font Awesome Free if publishing commercially without a license.)*
