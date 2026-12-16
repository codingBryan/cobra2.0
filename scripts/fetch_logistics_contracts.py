"""
Fetches Kenya unallocated sales contracts from the BIReports SQL Server (same source as sol_connect.py)
and prints them as JSON on stdout. Called by the Next.js route app/api/sync_contracts/route.ts.

Requirements: pip install pyodbc, plus the Microsoft "ODBC Driver 17/18 for SQL Server".
Must run on a machine on the company network / VPN; with USE_WINDOWS_AUTH the SQL login is the
Windows account that started the web server.

Errors go to stderr with a non-zero exit code. To change the query without editing this file,
set the LOGISTICS_SQL_QUERY environment variable.
"""

import json
import os
import sys
from datetime import date, datetime
from decimal import Decimal

import pyodbc

SERVER = "SUCTDP"
DATABASE = "BIReports"

QUERY = os.environ.get(
    "LOGISTICS_SQL_QUERY",
    "SELECT * FROM [sol].[vbiLogisticReport] where [Origin] = 'KENY' and [Status] = '6-Sales Unallocated'",
)

USE_WINDOWS_AUTH = True
USERNAME = os.environ.get("LOGISTICS_SQL_USER", "")
PASSWORD = os.environ.get("LOGISTICS_SQL_PASSWORD", "")

# Columns the web app needs from the result set. This report lists purchase-side and sale-side columns
# side by side ("MT" / "Ship." are the purchase side and are empty for unallocated sales), so we read the sale side.
WANTED_COLUMNS = ["Sale Ctr.", "SMT", "Client", "S.Ship.", "S.Cert"]


def pick_driver() -> str:
    installed = pyodbc.drivers()
    for name in ("ODBC Driver 18 for SQL Server", "ODBC Driver 17 for SQL Server", "SQL Server"):
        if name in installed:
            return name
    sys.exit(f"No SQL Server ODBC driver found. Installed drivers: {installed}")


def build_conn_str(driver: str) -> str:
    parts = [
        f"DRIVER={{{driver}}}",
        f"SERVER={SERVER}",
        f"DATABASE={DATABASE}",
        "TrustServerCertificate=yes",
        "Encrypt=yes",
    ]
    if USE_WINDOWS_AUTH:
        parts.append("Trusted_Connection=yes")
    else:
        parts += [f"UID={USERNAME}", f"PWD={PASSWORD}"]
    return ";".join(parts) + ";"


def to_json_value(value):
    if value is None:
        return None
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, (int, float, str, bool)):
        return value
    return str(value)


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        with pyodbc.connect(build_conn_str(pick_driver()), timeout=10) as conn:
            cursor = conn.cursor()
            cursor.execute(QUERY)
            columns = [c[0] for c in cursor.description]
            missing = [c for c in WANTED_COLUMNS if c not in columns]
            if missing:
                sys.exit(f"Query result is missing expected column(s): {missing}. Columns returned: {columns}")
            idx = {c: columns.index(c) for c in WANTED_COLUMNS}
            rows = [{c: to_json_value(r[idx[c]]) for c in WANTED_COLUMNS} for r in cursor.fetchall()]
    except pyodbc.Error as e:
        sys.exit(f"Connection or query failed: {e}")

    print(json.dumps(rows))


if __name__ == "__main__":
    main()
