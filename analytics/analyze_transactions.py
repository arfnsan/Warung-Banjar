"""
ETL, Analisis Transaksi (Pandas), dan Visualisasi (Matplotlib)
untuk Warban - Warung Masakan Banjar.

Contoh pemakaian:
  python analytics/analyze_transactions.py
  python analytics/analyze_transactions.py --csv path/to/warban_etl_transaksi.csv --months 1
"""

from __future__ import annotations

import argparse
import sqlite3
from pathlib import Path

import matplotlib.pyplot as plt
import pandas as pd

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_DB = ROOT_DIR / "backend" / "data" / "warban.db"
OUTPUT_DIR = Path(__file__).resolve().parent / "output"


def extract_from_sqlite(db_path: Path) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    """Extract tabel orders, order_items, dan analytics_events dari SQLite."""
    if not db_path.exists():
        raise FileNotFoundError(f"Database tidak ditemukan: {db_path}")

    with sqlite3.connect(db_path) as conn:
        orders = pd.read_sql_query("SELECT * FROM orders", conn)
        order_items = pd.read_sql_query("SELECT * FROM order_items", conn)
        events = pd.read_sql_query("SELECT * FROM analytics_events", conn)
    return orders, order_items, events


def extract_from_csv(csv_path: Path) -> pd.DataFrame:
    """Extract dataset hasil export CSV dari dashboard admin."""
    if not csv_path.exists():
        raise FileNotFoundError(f"File CSV tidak ditemukan: {csv_path}")
    first_line = csv_path.read_text(encoding="utf-8-sig").splitlines()[0].strip()
    if first_line.lower().startswith("sep="):
        sep = first_line[4:].strip() or ";"
        return pd.read_csv(csv_path, sep=sep, skiprows=1, encoding="utf-8-sig")
    return pd.read_csv(csv_path, sep=None, engine="python", encoding="utf-8-sig")


def clean_orders(df: pd.DataFrame) -> pd.DataFrame:
    """Transform & Cleaning: buang duplikat, nilai kosong, dan pesanan dibatalkan."""
    cleaned = df.copy()
    cleaned = cleaned.rename(columns={
        "Tanggal & Waktu (WITA)": "waktu_wita",
        "Total Bayar (Rp)": "total",
        "Status Pesanan": "status",
        "No. WhatsApp": "telepon",
        "Nama Pelanggan": "nama_pelanggan",
    })
    cleaned = cleaned.drop_duplicates()
    if "status" in cleaned.columns:
        cleaned = cleaned[~cleaned["status"].isin(["cancelled", "Dibatalkan"])]

    time_col = "waktu_wita" if "waktu_wita" in cleaned.columns else "created_at"
    cleaned["waktu"] = pd.to_datetime(cleaned[time_col], errors="coerce")
    if time_col == "created_at":
        cleaned["waktu"] = cleaned["waktu"] + pd.Timedelta(hours=8)
    cleaned = cleaned.dropna(subset=["waktu", "total"])
    if cleaned["total"].dtype == object:
        cleaned["total"] = cleaned["total"].astype(str).str.replace(r"[^\d\-]", "", regex=True)
    cleaned["total"] = pd.to_numeric(cleaned["total"], errors="coerce").fillna(0)
    cleaned["tanggal"] = cleaned["waktu"].dt.date.astype(str)
    return cleaned


def compute_kpis(
    orders: pd.DataFrame,
    events: pd.DataFrame | None = None,
    retention_months: float = 1.0,
) -> dict[str, float | int]:
    """Hitung KPI E-Commerce: CVR, AOV, CLV, dan Bounce Rate."""
    total_orders = int(len(orders))
    total_revenue = float(orders["total"].sum()) if total_orders else 0.0
    phone_col = "telepon" if "telepon" in orders.columns else "phone"
    unique_customers = int(orders[phone_col].nunique()) if total_orders else 0

    visitors = 0
    bounce_rate = 0.0
    if events is not None and not events.empty:
        pv_sessions = set(events.loc[events["event_name"] == "page_view", "session_id"])
        visitors = len(pv_sessions)
        if visitors > 0:
            ev_counts = events.groupby("session_id")["event_name"].nunique()
            bounced = sum(1 for s in pv_sessions if ev_counts.get(s, 0) <= 1)
            bounce_rate = round((bounced / visitors) * 100, 2)

    total_visitors = max(visitors, total_orders)
    cvr = round((total_orders / total_visitors) * 100, 2) if total_visitors > 0 else 0.0
    aov = round(total_revenue / total_orders) if total_orders > 0 else 0
    avg_freq = round(total_orders / unique_customers, 2) if unique_customers > 0 else 0.0
    clv = round(aov * avg_freq * retention_months)

    return {
        "total_visitors": total_visitors,
        "total_orders": total_orders,
        "total_revenue": int(total_revenue),
        "unique_customers": unique_customers,
        "cvr": cvr,
        "aov": aov,
        "avg_frequency": avg_freq,
        "clv": clv,
        "bounce_rate": bounce_rate,
    }


def plot_daily_trend(daily_sales: pd.DataFrame, out_path: Path) -> None:
    """Visualisasi Line Chart tren penjualan harian."""
    if daily_sales.empty:
        return
    fig, ax = plt.subplots(figsize=(9, 4.5))
    ax.plot(daily_sales["tanggal"], daily_sales["omzet"], marker="o", color="#0d6efd", linewidth=2)
    ax.fill_between(daily_sales["tanggal"], daily_sales["omzet"], color="#0d6efd", alpha=0.12)
    ax.set_title("Tren Penjualan Harian Warung Banjar")
    ax.set_xlabel("Tanggal (WITA)")
    ax.set_ylabel("Omzet (Rp)")
    plt.xticks(rotation=30, ha="right")
    plt.tight_layout()
    fig.savefig(out_path, dpi=150)
    plt.close(fig)


def plot_top_products(top_products: pd.DataFrame, out_path: Path) -> None:
    """Visualisasi Bar Chart produk terlaris."""
    if top_products.empty:
        return
    fig, ax = plt.subplots(figsize=(8, 4.5))
    ax.bar(top_products["name"], top_products["terjual"], color="#d92b1c")
    ax.set_title("5 Menu Terlaris Warung Banjar")
    ax.set_xlabel("Menu")
    ax.set_ylabel("Porsi Terjual")
    plt.xticks(rotation=20, ha="right")
    plt.tight_layout()
    fig.savefig(out_path, dpi=150)
    plt.close(fig)


def plot_funnel(events: pd.DataFrame, total_orders: int, out_path: Path) -> None:
    """Visualisasi Bar Chart Conversion Funnel."""
    stages = ["page_view", "view_item", "add_to_cart", "begin_checkout", "purchase"]
    counts = []
    for st in stages:
        if st == "purchase":
            counts.append(total_orders)
        elif events is not None and not events.empty:
            counts.append(int(events.loc[events["event_name"] == st, "session_id"].nunique()))
        else:
            counts.append(0)

    fig, ax = plt.subplots(figsize=(8, 4.5))
    ax.bar(stages, counts, color=["#6c757d", "#0dcaf0", "#ffc107", "#fd7e14", "#198754"])
    ax.set_title("Conversion Funnel Pengunjung")
    ax.set_ylabel("Jumlah Sesi / Order")
    plt.tight_layout()
    fig.savefig(out_path, dpi=150)
    plt.close(fig)


def main() -> None:
    parser = argparse.ArgumentParser(description="Analisis ETL & KPI Warung Banjar")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="Path ke SQLite database")
    parser.add_argument("--csv", type=Path, default=None, help="Path ke CSV hasil export ETL")
    parser.add_argument("--months", type=float, default=1.0, help="Lama berlangganan (bulan) untuk CLV")
    args = parser.parse_args()

    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

    if args.csv:
        raw_orders = extract_from_csv(args.csv)
        order_items = pd.DataFrame()
        events = pd.DataFrame()
    else:
        raw_orders, order_items, events = extract_from_sqlite(args.db)

    orders = clean_orders(raw_orders)
    orders.to_csv(OUTPUT_DIR / "etl_cleaned.csv", index=False)

    daily_sales = (
        orders.groupby("tanggal", as_index=False)
        .agg(transaksi=("total", "count"), omzet=("total", "sum"), rata_rata=("total", "mean"))
        .sort_values("tanggal")
    )

    top_products = pd.DataFrame()
    if not order_items.empty and not orders.empty:
        merged = pd.merge(
            order_items,
            orders[["id", "tanggal"]],
            left_on="order_id",
            right_on="id",
            how="inner",
        )
        merged["pendapatan"] = merged["price"] * merged["qty"]
        top_products = (
            merged.groupby("name", as_index=False)
            .agg(terjual=("qty", "sum"), pendapatan=("pendapatan", "sum"))
            .sort_values("terjual", ascending=False)
            .head(5)
        )

    phone_col = "telepon" if "telepon" in orders.columns else "phone"
    name_col = "nama_pelanggan" if "nama_pelanggan" in orders.columns else "customer_name"
    top_customers = (
        orders.groupby(phone_col, as_index=False)
        .agg(nama=(name_col, "first"), frekuensi=("total", "count"), total_belanja=("total", "sum"))
        .sort_values(["frekuensi", "total_belanja"], ascending=False)
        .head(5)
    )

    kpis = compute_kpis(orders, events if not events.empty else None, retention_months=args.months)

    plot_daily_trend(daily_sales, OUTPUT_DIR / "tren_penjualan.png")
    plot_top_products(top_products, OUTPUT_DIR / "produk_terlaris.png")
    plot_funnel(events, kpis["total_orders"], OUTPUT_DIR / "funnel_konversi.png")

    print("=== KPI E-COMMERCE WARUNG BANJAR ===")
    for k, v in kpis.items():
        print(f"{k}: {v}")
    print("\n=== TOP 5 PELANGGAN ===")
    print(top_customers.to_string(index=False) if not top_customers.empty else "Belum ada data.")
    print(f"\nOutput ETL & grafik tersimpan di: {OUTPUT_DIR}")


if __name__ == "__main__":
    main()
