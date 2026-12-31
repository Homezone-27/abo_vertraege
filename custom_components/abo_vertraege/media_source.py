"""Übergibt die PDF der Kostenteilung während des Versands an die SMTP-Integration.

Die SMTP-Integration nimmt Anhänge nur als Medienquelle an. Die Datei ist
ausschließlich über einen zufälligen Schlüssel und nur während des Versands erreichbar.
"""

from __future__ import annotations

from homeassistant.components.media_player import MediaClass
from homeassistant.components.media_source import (
    BrowseMediaSource,
    MediaSource,
    MediaSourceItem,
    PlayMedia,
    Unresolvable,
)
from homeassistant.core import HomeAssistant

from .const import DEFAULT_NAME, DOMAIN
from .websocket import DATEN_ANHAENGE


async def async_get_media_source(hass: HomeAssistant) -> AboMedienquelle:
    return AboMedienquelle(hass)


class AboMedienquelle(MediaSource):
    """Medienquelle für den E-Mail-Anhang."""

    name = DEFAULT_NAME

    def __init__(self, hass: HomeAssistant) -> None:
        super().__init__(DOMAIN)
        self.hass = hass

    async def async_resolve_media(self, item: MediaSourceItem) -> PlayMedia:
        pfad = self.hass.data.get(DATEN_ANHAENGE, {}).get(item.identifier)
        if pfad is None:
            raise Unresolvable("Anhang nicht mehr vorhanden")
        return PlayMedia("", "application/pdf", path=pfad)

    async def async_browse_media(self, item: MediaSourceItem) -> BrowseMediaSource:
        # Hier gibt es nichts zu durchsuchen.
        return BrowseMediaSource(
            domain=DOMAIN,
            identifier=None,
            media_class=MediaClass.DIRECTORY,
            media_content_type="",
            title=self.name,
            can_play=False,
            can_expand=False,
            children=[],
        )
