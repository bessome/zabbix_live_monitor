FROM python:3.11-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates iputils-ping rsh-client \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

RUN groupadd --gid 10001 monitor \
    && useradd --uid 10001 --gid monitor --home-dir /app --no-create-home monitor \
    && mkdir /data \
    && chown monitor:monitor /data

COPY main.py app_config.py app_storage.py app_web.py zabbix_service.py \
     routes_account.py routes_devices.py routes_settings.py registration_mail.py \
     ping_monitor.py snmp_monitor.py switch_monitor.py cable_test.py mac_vendors.py \
     cmts_monitor.py cmts_groups.py cmts_cli.py modem_status.py modem_reboot.py docsis_modem.py routes_cmts.py routes_onu.py ./
COPY templates ./templates
COPY static ./static
COPY data ./data
COPY edfa_topology.py edfa-tallinn.json edfa-tallinn-layout.json ./

USER monitor
EXPOSE 8000

CMD ["python", "-m", "uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
