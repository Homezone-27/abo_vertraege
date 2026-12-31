"""WebSocket-Befehle der Karte „Kostenteilung“: Kontodaten und E-Mail-Versand."""

from __future__ import annotations

import base64
import binascii
import logging
import re
import secrets
import shutil
import tempfile
from pathlib import Path
from typing import Any

import voluptuous as vol

from homeassistant.auth.permissions.const import POLICY_CONTROL, POLICY_READ
from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import config_validation as cv, entity_registry as er

from .const import DOMAIN
from .manager import AboManager

_LOGGER = logging.getLogger(__name__)

MAX_PDF = 2 * 1024 * 1024
DATEN_ANHAENGE = f"{DOMAIN}_anhaenge"  # Schlüssel -> Pfad, nur während des Versands gefüllt


@callback
def async_register(hass: HomeAssistant) -> None:
    """Befehle anmelden (einmal pro Home Assistant)."""
    hass.data.setdefault(DATEN_ANHAENGE, {})
    for befehl in (ws_konto_lesen, ws_konten_speichern, ws_mail_ziele, ws_mail_senden):
        websocket_api.async_register_command(hass, befehl)


def _manager(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
    recht: str,
) -> AboManager | None:
    """Liste zur Anfrage suchen und die Rechte des Benutzers prüfen."""
    if not connection.user.permissions.check_entity(msg["entity_id"], recht):
        connection.send_error(msg["id"], websocket_api.ERR_UNAUTHORIZED, "Keine Berechtigung")
        return None
    for entry in hass.config_entries.async_loaded_entries(DOMAIN):
        if entry.runtime_data.entity_id == msg["entity_id"]:
            return entry.runtime_data
    connection.send_error(msg["id"], websocket_api.ERR_NOT_FOUND, "Liste nicht gefunden")
    return None


@websocket_api.websocket_command(
    {vol.Required("type"): f"{DOMAIN}/konto/lesen", vol.Required("entity_id"): cv.entity_id}
)
@callback
def ws_konto_lesen(hass, connection, msg) -> None:
    """Kontodaten aller Konten lesen."""
    if manager := _manager(hass, connection, msg, POLICY_READ):
        connection.send_result(msg["id"], _konten(manager))


def _konten(manager: AboManager) -> dict[str, Any]:
    leer = {"inhaber": "", "iban": "", "zweck": ""}
    return {**leer, **manager.konto, "weitere": manager.weitere}


def _kontodaten(daten: dict[str, Any]) -> dict[str, Any]:
    sauber = {k: v.strip() if isinstance(v, str) else v for k, v in daten.items()}
    sauber["iban"] = re.sub(r"\s", "", sauber["iban"]).upper()
    return sauber


KONTO_FELDER = {
    vol.Required("inhaber"): vol.All(str, vol.Length(max=70)),
    vol.Required("iban"): vol.All(str, vol.Length(max=42)),
    vol.Required("zweck"): vol.All(str, vol.Length(max=100)),
}


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/konten/speichern",
        vol.Required("entity_id"): cv.entity_id,
        vol.Required("haupt"): vol.Schema(KONTO_FELDER),
        vol.Required("weitere"): vol.All(
            [
                vol.Schema(
                    {
                        **KONTO_FELDER,
                        vol.Required("id"): vol.All(str, vol.Length(max=64)),
                        vol.Required("name"): vol.All(str, vol.Length(max=50)),
                        vol.Required("ueberweiser"): [str],
                    }
                )
            ],
            vol.Length(max=10),
        ),
    }
)
@websocket_api.async_response
async def ws_konten_speichern(hass, connection, msg) -> None:
    """Hauptkonto und weitere Konten speichern."""
    if not (manager := _manager(hass, connection, msg, POLICY_CONTROL)):
        return
    try:
        await manager.async_konten_speichern(
            _kontodaten(msg["haupt"]), [_kontodaten(k) for k in msg["weitere"]]
        )
    except ValueError as err:
        connection.send_error(msg["id"], websocket_api.ERR_INVALID_FORMAT, str(err))
        return
    connection.send_result(msg["id"], _konten(manager))


@callback
def _mail_ziele(hass: HomeAssistant) -> dict[str, str]:
    """Empfänger der eingerichteten SMTP-Integration: Entity-ID -> Name."""
    if not hass.services.has_service("smtp", "send_message"):
        return {}
    ziele = {}
    for eintrag in er.async_get(hass).entities.values():
        if eintrag.platform != "smtp" or eintrag.domain != "notify" or eintrag.disabled_by:
            continue
        zustand = hass.states.get(eintrag.entity_id)
        if zustand is None or zustand.state == "unavailable":
            continue
        ziele[eintrag.entity_id] = eintrag.name or eintrag.original_name or zustand.name
    return dict(sorted(ziele.items(), key=lambda z: z[1].casefold()))


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/mail/ziele"})
@callback
def ws_mail_ziele(hass, connection, msg) -> None:
    """Mögliche Empfänger für den Versand über Home Assistant."""
    darf = connection.user.permissions.check_entity
    connection.send_result(
        msg["id"],
        [
            {"entity_id": e, "name": n}
            for e, n in _mail_ziele(hass).items()
            if darf(e, POLICY_CONTROL)
        ],
    )


def _datei_anlegen(name: str, inhalt: bytes) -> Path:
    pfad = Path(tempfile.mkdtemp(prefix="abo_vertraege_")) / name
    pfad.write_bytes(inhalt)
    return pfad


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/mail/senden",
        vol.Required("entity_id"): cv.entity_id,
        vol.Required("empfaenger"): vol.All([cv.entity_id], vol.Length(min=1, max=20)),
        vol.Required("betreff"): vol.All(str, vol.Length(min=1, max=200)),
        vol.Required("text"): vol.All(str, vol.Length(max=10000)),
        vol.Required("dateiname"): vol.Match(r"^[A-Za-z0-9_-]{1,80}\.pdf$"),
        vol.Required("pdf"): vol.All(str, vol.Length(max=MAX_PDF * 4 // 3 + 4)),
    }
)
@websocket_api.async_response
async def ws_mail_senden(hass, connection, msg) -> None:
    """PDF über die SMTP-Integration an die gewählten Empfänger schicken."""
    if not _manager(hass, connection, msg, POLICY_CONTROL):
        return
    ziele = _mail_ziele(hass)
    empfaenger = list(dict.fromkeys(msg["empfaenger"]))
    if any(
        e not in ziele or not connection.user.permissions.check_entity(e, POLICY_CONTROL)
        for e in empfaenger
    ):
        connection.send_error(msg["id"], websocket_api.ERR_NOT_ALLOWED, "Unbekannter Empfänger")
        return
    try:
        inhalt = base64.b64decode(msg["pdf"], validate=True)
    except (binascii.Error, ValueError):
        inhalt = b""
    if not inhalt.startswith(b"%PDF-"):
        connection.send_error(msg["id"], websocket_api.ERR_INVALID_FORMAT, "Keine gültige PDF")
        return

    anhaenge: dict[str, Path] = hass.data[DATEN_ANHAENGE]
    schluessel = secrets.token_urlsafe(24)
    pfad = await hass.async_add_executor_job(_datei_anlegen, msg["dateiname"], inhalt)
    anhaenge[schluessel] = pfad
    gesendet: list[str] = []
    fehler: list[dict[str, str]] = []
    try:
        for ziel in empfaenger:
            try:
                await hass.services.async_call(
                    "smtp",
                    "send_message",
                    {
                        "entity_id": ziel,
                        "title": " ".join(msg["betreff"].split()),
                        "message": msg["text"],
                        "attachments": [
                            {
                                "media_source": {
                                    "media_content_id": f"media-source://{DOMAIN}/{schluessel}",
                                    "media_content_type": "application/pdf",
                                },
                                "filename": msg["dateiname"],
                            }
                        ],
                    },
                    blocking=True,
                    context=connection.context(msg),
                )
            except Exception as err:  # noqa: BLE001 - ein kaputter Empfänger soll die anderen nicht stoppen
                _LOGGER.warning("E-Mail an %s fehlgeschlagen: %s", ziel, err)
                fehler.append({"name": ziele[ziel], "meldung": str(err)})
            else:
                gesendet.append(ziele[ziel])
    finally:
        anhaenge.pop(schluessel, None)
        await hass.async_add_executor_job(shutil.rmtree, pfad.parent, True)
    connection.send_result(msg["id"], {"gesendet": gesendet, "fehler": fehler})
