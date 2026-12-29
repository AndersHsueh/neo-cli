# neo trash guard library (issue #178). POSIX sh.
# Sourced by rm/find/cp/ssh wrappers. Never falls back to unlink on move failure.

neo_home() {
  _h=${HOME:-/}
  if [ -d "$_h" ]; then
    CDPATH= cd -P -- "$_h" 2>/dev/null && pwd && return 0
  fi
  printf '%s\n' "$_h"
}

neo_guard_bin() {
  if [ -n "${NEO_TRASH_GUARD_BIN-}" ]; then
    printf '%s\n' "$NEO_TRASH_GUARD_BIN"
    return 0
  fi
  printf '%s\n' "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
}

neo_real_cmd() {
  _name=$1
  _guard=$(neo_guard_bin)
  _oldifs=$IFS
  IFS=:
  for _dir in $PATH; do
    [ -n "$_dir" ] || _dir=.
    [ "$_dir" = "$_guard" ] && continue
    if [ -x "$_dir/$_name" ] && [ ! -d "$_dir/$_name" ]; then
      IFS=$_oldifs
      printf '%s\n' "$_dir/$_name"
      return 0
    fi
  done
  IFS=$_oldifs
  return 1
}

neo_real_cp() {
  neo_real_cmd cp || printf '%s\n' /bin/cp
}

neo_logical_collapse() {
  _in=$1
  _acc=""
  _oldifs=$IFS
  case $- in
    *f*) _hadf=1 ;;
    *) _hadf=0; set -f ;;
  esac
  IFS=/
  set -- $_in
  IFS=$_oldifs
  for _c in "$@"; do
    [ -n "$_c" ] || continue
    [ "$_c" = "." ] && continue
    if [ "$_c" = ".." ]; then
      _acc=${_acc%/*}
      continue
    fi
    _acc="$_acc/$_c"
  done
  [ "$_hadf" = 1 ] || set +f
  [ -n "$_acc" ] || _acc=/
  printf '%s\n' "$_acc"
}

neo_abs_path() {
  _p=$1
  while [ "$_p" != "/" ] && [ "${_p%/}" != "$_p" ]; do
    _p=${_p%/}
  done
  [ -n "$_p" ] || _p=/
  case $_p in
    /*) ;;
    *) _p="$(pwd)/$_p" ;;
  esac
  _p=$(neo_logical_collapse "$_p")
  if [ "$_p" = "/" ]; then
    printf '%s\n' /
    return 0
  fi
  _base=$(basename -- "$_p")
  _parent=$(dirname -- "$_p")
  if [ -d "$_parent" ]; then
    _phys=$(CDPATH= cd -P -- "$_parent" 2>/dev/null && pwd) || _phys=$_parent
    if [ "$_phys" = "/" ]; then
      printf '%s\n' "/$_base"
    else
      printf '%s\n' "$_phys/$_base"
    fi
    return 0
  fi
  printf '%s\n' "$_p"
}

neo_encode_path() {
  printf '%s' "$1" | sed 's|%|%25|g; s|/|%2F|g'
}

neo_neo_trash_root() {
  printf '%s\n' "$(neo_home)/temp/neo-trash"
}

neo_has_system_trash() {
  if [ "$(uname -s)" != Darwin ] && command -v gio >/dev/null 2>&1; then
    return 0
  fi
  if command -v trash-put >/dev/null 2>&1; then
    return 0
  fi
  if [ -d "$(neo_home)/.Trash" ]; then
    return 0
  fi
  if [ -d "$(neo_home)/.local/share/Trash/files" ]; then
    return 0
  fi
  return 1
}

neo_write_origin() {
  _dir=$1
  _abs=$2
  printf '%s\n' "$_abs" > "$_dir/.neo-origin" || return 1
  return 0
}

neo_backup_copy_to_neo_trash() {
  _src=$1
  _abs=$(neo_abs_path "$_src")
  _stamp=$(date -u +%Y%m%dT%H%M%SZ)
  _enc=$(neo_encode_path "$_abs")
  _root=$(neo_neo_trash_root)
  _realcp=$(neo_real_cp)
  mkdir -p "$_root" || {
    echo "neo-trash: 无法创建 $_root，未改动 $_abs" >&2
    return 1
  }
  _dest_dir="$_root/${_stamp}--${_enc}"
  _n=0
  while [ -e "$_dest_dir" ]; do
    _n=$((_n + 1))
    _dest_dir="$_root/${_stamp}--${_enc}--${_n}"
  done
  mkdir -p "$_dest_dir" || {
    echo "neo-trash: 无法创建 $_dest_dir，未改动 $_abs" >&2
    return 1
  }
  _base=$(basename -- "$_abs")
  if [ -d "$_src" ] && [ ! -L "$_src" ]; then
    "$_realcp" -a -- "$_src" "$_dest_dir/$_base" || {
      echo "neo-trash: 留底失败 $_abs" >&2
      return 1
    }
  else
    "$_realcp" -p -- "$_src" "$_dest_dir/$_base" || "$_realcp" -- "$_src" "$_dest_dir/$_base" || {
      echo "neo-trash: 留底失败 $_abs" >&2
      return 1
    }
  fi
  neo_write_origin "$_dest_dir" "$_abs" || {
    echo "neo-trash: 无法记下原路径 $_abs" >&2
    return 1
  }
  return 0
}

neo_try_xdg_trash() {
  _src=$1
  _files="$(neo_home)/.local/share/Trash/files"
  _info="$(neo_home)/.local/share/Trash/info"
  [ -d "$_files" ] || return 1
  mkdir -p "$_info" || return 1
  _abs=$(neo_abs_path "$_src")
  _base=$(basename -- "$_abs")
  _dest="$_files/$_base"
  _n=0
  while [ -e "$_dest" ] || [ -e "$_info/$(basename -- "$_dest").trashinfo" ]; do
    _n=$((_n + 1))
    _dest="$_files/${_base}.${_n}"
  done
  mv -- "$_src" "$_dest" || return 1
  _date=$(date +%Y-%m-%dT%H:%M:%S)
  printf '[Trash Info]\nPath=%s\nDeletionDate=%s\n' "$_abs" "$_date" > "$_info/$(basename -- "$_dest").trashinfo" || true
  return 0
}

neo_try_system_trash() {
  _src=$1
  if [ "$(uname -s)" != Darwin ] && command -v gio >/dev/null 2>&1; then
    if gio trash -- "$_src" >/dev/null 2>&1 && [ ! -e "$_src" ]; then
      return 0
    fi
  fi
  if command -v trash-put >/dev/null 2>&1; then
    if trash-put -- "$_src" >/dev/null 2>&1 && [ ! -e "$_src" ]; then
      return 0
    fi
  fi
  if [ -d "$(neo_home)/.Trash" ]; then
    _abs=$(neo_abs_path "$_src")
    _base=$(basename -- "$_abs")
    _dest="$(neo_home)/.Trash/${_base}"
    _n=0
    while [ -e "$_dest" ]; do
      _n=$((_n + 1))
      _dest="$(neo_home)/.Trash/${_base}.${_n}"
    done
    if mv -- "$_src" "$_dest"; then
      printf '%s\n' "$_abs" > "${_dest}.neo-origin" 2>/dev/null || true
      return 0
    fi
  fi
  neo_try_xdg_trash "$_src"
}

neo_move_to_neo_trash() {
  _src=$1
  _abs=$(neo_abs_path "$_src")
  _stamp=$(date -u +%Y%m%dT%H%M%SZ)
  _enc=$(neo_encode_path "$_abs")
  _root=$(neo_neo_trash_root)
  mkdir -p "$_root" || {
    echo "neo-trash: 无法创建 $_root，未删除 $_abs" >&2
    return 1
  }
  _dest_dir="$_root/${_stamp}--${_enc}"
  _n=0
  while [ -e "$_dest_dir" ]; do
    _n=$((_n + 1))
    _dest_dir="$_root/${_stamp}--${_enc}--${_n}"
  done
  mkdir -p "$_dest_dir" || {
    echo "neo-trash: 无法创建 $_dest_dir，未删除 $_abs" >&2
    return 1
  }
  _base=$(basename -- "$_abs")
  if ! mv -- "$_src" "$_dest_dir/$_base"; then
    echo "neo-trash: 移动失败，未删除 $_abs" >&2
    return 1
  fi
  if ! neo_write_origin "$_dest_dir" "$_abs"; then
    echo "neo-trash: 已移动但无法记下原路径 $_abs" >&2
    return 1
  fi
  return 0
}

neo_trash_one() {
  _src=$1
  if [ ! -e "$_src" ] && [ ! -L "$_src" ]; then
    echo "neo-trash: 不存在 $_src" >&2
    return 1
  fi
  if neo_has_system_trash; then
    if neo_try_system_trash "$_src"; then
      return 0
    fi
  fi
  neo_move_to_neo_trash "$_src"
}

neo_under_temp() {
  _abs=$(neo_abs_path "$1")
  _temp=$(neo_abs_path "$(neo_home)/temp")
  _trash=$(neo_abs_path "$(neo_home)/temp/neo-trash")
  [ "$_abs" = "$_temp" ] && return 1
  [ "$_abs" = "$_trash" ] && return 1
  case $_abs in
    "$_temp"/*) return 0 ;;
  esac
  return 1
}

neo_is_filename_char() {
  case "$1" in
    [A-Za-z0-9._-]) return 0 ;;
  esac
  return 1
}

neo_last_char() {
  [ -n "$1" ] || return 0
  _s=$1
  printf '%s' "${_s#"${_s%?}"}"
}

neo_first_char() {
  [ -n "$1" ] || return 0
  _s=$1
  printf '%s' "${_s%"${_s#?}"}"
}

neo_text_has_bounded() {
  _hay=$1
  _needle=$2
  [ -n "$_needle" ] || return 1
  _rest=$_hay
  while :; do
    case $_rest in
      *"$_needle"*) ;;
      *) return 1 ;;
    esac
    _before=${_rest%%"$_needle"*}
    _after=${_rest#*"$_needle"}
    _prev=$(neo_last_char "$_before")
    _next=$(neo_first_char "$_after")
    if ! neo_is_filename_char "$_prev" && ! neo_is_filename_char "$_next"; then
      return 0
    fi
    _rest=$_after
  done
}

neo_user_named_temp_cleanup() {
  _target=$1
  _text=${NEO_TRASH_USER_TEXT-}
  [ -n "$_text" ] || return 1
  neo_under_temp "$_target" || return 1
  _home=$(neo_home)
  if ! neo_text_has_bounded "$_text" "~/temp" &&
    ! neo_text_has_bounded "$_text" "\$HOME/temp" &&
    ! neo_text_has_bounded "$_text" "${_home}/temp" &&
    ! neo_text_has_bounded "$_text" "temp/"; then
    return 1
  fi
  case $_text in
    *清理*|*删除*|*清掉*|*删掉*|*清除*|*清空*|*remove*|*delete*|*Delete*|*clean*|*Clean*|*rm\ *|*rm\	*) ;;
    *) return 1 ;;
  esac
  _abs=$(neo_abs_path "$_target")
  _base=$(basename -- "$_abs")
  if neo_text_has_bounded "$_text" "$_abs"; then
    return 0
  fi
  if neo_text_has_bounded "$_text" "$_target"; then
    return 0
  fi
  if neo_text_has_bounded "$_text" "~/temp/$_base"; then
    return 0
  fi
  if neo_text_has_bounded "$_text" "temp/$_base"; then
    return 0
  fi
  if neo_text_has_bounded "$_text" "$_base"; then
    return 0
  fi
  return 1
}

neo_b64_decode() {
  if printf '' | base64 -d >/dev/null 2>&1; then
    base64 -d
  else
    base64 -D
  fi
}

neo_real_rm() {
  neo_real_cmd rm || printf '%s\n' /bin/rm
}
