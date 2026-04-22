"""Module docstring."""

import os
from pathlib import Path

MAX_SIZE = 100

_private_var = "hidden"


def greet(name: str) -> str:
    """Say hello to someone."""
    return f"Hello, {name}"


def _internal():
    greet("world")


class Config:
    """Configuration holder."""
    host: str
    port: int

    def __init__(self, host: str, port: int) -> None:
        self.host = host
        self.port = port

    def validate(self) -> bool:
        """Check if config is valid."""
        return self.host != ""

    @property
    def address(self) -> str:
        return f"{self.host}:{self.port}"

    @staticmethod
    def default_port() -> int:
        return 8080


class Handler:
    def serve(self, request: int) -> None:
        pass

    def close(self) -> None:
        pass


@dataclass
class Point:
    """A 2D point."""
    x: float
    y: float

    def distance(self, other: "Point") -> float:
        return ((self.x - other.x) ** 2 + (self.y - other.y) ** 2) ** 0.5
