"""User-initiated suggestions for an authenticated extension session."""
from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db import get_db
from app.models import User
from app.schemas.assist import AssistRequest, AssistResponse
from app.services.ai_assist.deepseek import DeepSeekMatcher
from app.services.ai_assist.service import suggest
from app.services.ai_assist.shortening import ShortenRequest, shorten
from app.services.auth_ext import get_current_ext_user

router = APIRouter(prefix="/fill", tags=["fill"])


@router.post("/assist", response_model=AssistResponse)
def assist(body: AssistRequest, user: User = Depends(get_current_ext_user), db: Session = Depends(get_db)):
    settings = get_settings()
    matcher = DeepSeekMatcher(
        settings.deepseek_api_key.get_secret_value(), settings.deepseek_model, settings.deepseek_timeout,
    )
    return suggest(db, user.id, body, matcher)


@router.post("/shorten")
def shorten_field(body: ShortenRequest, user: User = Depends(get_current_ext_user), db: Session = Depends(get_db)):
    return shorten(db, user.id, body)
