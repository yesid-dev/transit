from pydantic import BaseModel, ConfigDict, Field

from transit_ops.control.settings import LaneSettings as ControlSettings
from transit_ops.lake.settings import LaneSettings as CopyOutSettings
from transit_ops.live.settings import LaneSettings as LiveSettings


class LighterStorageSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")

    copy_out: CopyOutSettings = Field(default_factory=CopyOutSettings)
    live: LiveSettings = Field(default_factory=LiveSettings)
    control: ControlSettings = Field(default_factory=ControlSettings)
