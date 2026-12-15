"use strict";

// Pure-JS lossless fMP4 muxer + OPFS disk-staging helper for background.js.
// Runs in the extension background context (zero Firefox Xray compartment issues).
(function (root) {
  var OPFS_PREFIX = "vsc_bg_tmp_";
  var opfsSeq = 0;

  function readUint32(bytes, offset) {
    return (
      ((bytes[offset] << 24) |
        (bytes[offset + 1] << 16) |
        (bytes[offset + 2] << 8) |
        bytes[offset + 3]) >>>
      0
    );
  }

  function writeUint32(bytes, offset, val) {
    bytes[offset] = (val >>> 24) & 0xff;
    bytes[offset + 1] = (val >>> 16) & 0xff;
    bytes[offset + 2] = (val >>> 8) & 0xff;
    bytes[offset + 3] = val & 0xff;
  }

  function readBoxType(bytes, offset) {
    return String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3]
    );
  }

  function iterateBoxes(bytes, start, end, cb) {
    var pos = start;
    while (pos + 8 <= end) {
      var size = readUint32(bytes, pos);
      var type = readBoxType(bytes, pos + 4);
      var header = 8;
      if (size === 1) {
        if (pos + 16 > end) break;
        size = readUint32(bytes, pos + 8) * 4294967296 + readUint32(bytes, pos + 12);
        header = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < header || pos + size > end) break;
      cb(type, pos, pos + header, pos + size);
      pos += size;
    }
  }

  function wrapBox(type, children) {
    var total = 8;
    for (var i = 0; i < children.length; i++) total += children[i].length;
    var out = new Uint8Array(total);
    writeUint32(out, 0, total);
    out[4] = type.charCodeAt(0);
    out[5] = type.charCodeAt(1);
    out[6] = type.charCodeAt(2);
    out[7] = type.charCodeAt(3);
    var pos = 8;
    for (var j = 0; j < children.length; j++) {
      out.set(children[j], pos);
      pos += children[j].length;
    }
    return out;
  }

  function makeDefaultTrex(trackId) {
    var out = new Uint8Array(32);
    writeUint32(out, 0, 32);
    out[4] = 116; // t
    out[5] = 114; // r
    out[6] = 101; // e
    out[7] = 120; // x
    writeUint32(out, 12, trackId);
    writeUint32(out, 16, 1);
    return out;
  }

  function patchTrakIdAndReadTimescale(trakBytes, newTrackId) {
    var copy = trakBytes.slice();
    var timescale = 0;
    iterateBoxes(copy, 8, copy.length, function (type, start, bodyStart, end) {
      if (type === "tkhd") {
        var ver = copy[bodyStart];
        var idOff = ver === 1 ? bodyStart + 20 : bodyStart + 12;
        if (idOff + 4 <= end) {
          writeUint32(copy, idOff, newTrackId);
        }
      } else if (type === "mdia") {
        iterateBoxes(copy, bodyStart, end, function (mType, mStart, mBody, mEnd) {
          if (mType === "mdhd") {
            var mVer = copy[mBody];
            var tsOff = mVer === 1 ? mBody + 20 : mBody + 12;
            if (tsOff + 4 <= mEnd) {
              timescale = readUint32(copy, tsOff);
            }
          }
        });
      }
    });
    return { bytes: copy, timescale: timescale || 1000 };
  }

  function patchTrexTrackId(trexBytes, newTrackId) {
    var copy = trexBytes.slice();
    if (copy.length >= 16) {
      writeUint32(copy, 12, newTrackId);
    }
    return copy;
  }

  function patchMvhdNextTrackId(mvhdBytes, minNextId) {
    var copy = mvhdBytes.slice();
    if (copy.length >= 16) {
      var off = copy.length - 4;
      var cur = readUint32(copy, off);
      if (cur < minNextId) {
        writeUint32(copy, off, minNextId);
      }
    }
    return copy;
  }

  function findTfdtInMoof(bytes, start, end) {
    var tfdt = null;
    iterateBoxes(bytes, start, end, function (type, s, bodyStart, boxEnd) {
      if (type === "traf" && tfdt === null) {
        iterateBoxes(bytes, bodyStart, boxEnd, function (tType, ts, tBody, tEnd) {
          if (tType === "tfdt" && tfdt === null && tBody + 8 <= tEnd) {
            var ver = bytes[tBody];
            if (ver === 0) {
              tfdt = readUint32(bytes, tBody + 4);
            } else if (ver === 1 && tBody + 12 <= tEnd) {
              tfdt = readUint32(bytes, tBody + 4) * 4294967296 + readUint32(bytes, tBody + 8);
            }
          }
        });
      }
    });
    return tfdt;
  }

  function parseTrackStream(chunks) {
    var ftyp = null;
    var moov = null;
    var fragments = [];
    var pendingMoof = null;
    var carry = null;

    for (var i = 0; i < chunks.length; i++) {
      var bytes = chunks[i];
      if (!bytes || !bytes.length) continue;
      if (carry && carry.length) {
        var combined = new Uint8Array(carry.length + bytes.length);
        combined.set(carry, 0);
        combined.set(bytes, carry.length);
        bytes = combined;
        carry = null;
      }

      var pos = 0;
      var len = bytes.length;
      while (pos + 8 <= len) {
        var size = readUint32(bytes, pos);
        var type = readBoxType(bytes, pos + 4);
        var header = 8;
        if (size === 1) {
          if (pos + 16 > len) break;
          size = readUint32(bytes, pos + 8) * 4294967296 + readUint32(bytes, pos + 12);
          header = 16;
        } else if (size === 0) {
          size = len - pos;
        }
        if (size < header) break;
        if (pos + size > len) break;

        var slice = bytes.subarray(pos, pos + size);
        if (type === "ftyp") {
          ftyp = slice;
        } else if (type === "moov") {
          moov = slice;
        } else if (type === "moof") {
          pendingMoof = slice;
        } else if (type === "mdat" && pendingMoof) {
          fragments.push({ moof: pendingMoof, mdat: slice });
          pendingMoof = null;
        }
        pos += size;
      }

      if (pos < len) {
        carry = bytes.subarray(pos);
      }
    }
    return { ftyp: ftyp, moov: moov, fragments: fragments };
  }

  function parseMoovChildren(moovBytes) {
    var res = { mvhd: null, traks: [], mehd: null, trexes: [], others: [] };
    iterateBoxes(moovBytes, 8, moovBytes.length, function (type, start, bodyStart, end) {
      var slice = moovBytes.subarray(start, end);
      if (type === "mvhd") {
        res.mvhd = slice;
      } else if (type === "trak") {
        res.traks.push(slice);
      } else if (type === "mvex") {
        iterateBoxes(moovBytes, bodyStart, end, function (xType, xStart, xBody, xEnd) {
          var xSlice = moovBytes.subarray(xStart, xEnd);
          if (xType === "mehd") res.mehd = xSlice;
          else if (xType === "trex") res.trexes.push(xSlice);
        });
      } else {
        res.others.push(slice);
      }
    });
    return res;
  }

  function patchMoofAndGetTfdt(moofBytes, newTrackId) {
    var copy = moofBytes.slice();
    var tfdt = null;
    iterateBoxes(copy, 8, copy.length, function (type, start, bodyStart, end) {
      if (type === "traf") {
        iterateBoxes(copy, bodyStart, end, function (tType, tStart, tBody, tEnd) {
          if (tType === "tfhd" && tBody + 8 <= tEnd) {
            writeUint32(copy, tBody + 4, newTrackId);
          } else if (tType === "tfdt" && tfdt === null && tBody + 8 <= tEnd) {
            var ver = copy[tBody];
            if (ver === 0) {
              tfdt = readUint32(copy, tBody + 4);
            } else if (ver === 1 && tBody + 12 <= tEnd) {
              tfdt = readUint32(copy, tBody + 4) * 4294967296 + readUint32(copy, tBody + 8);
            }
          }
        });
      }
    });
    return { moof: copy, tfdt: tfdt };
  }

  function patchMoofSeqNum(moofBytes, seqNum) {
    iterateBoxes(moofBytes, 8, moofBytes.length, function (type, start, bodyStart, end) {
      if (type === "mfhd" && bodyStart + 8 <= end) {
        writeUint32(moofBytes, bodyStart + 4, seqNum);
      }
    });
  }

  function muxFmp4Chunks(videoChunks, audioChunks) {
    try {
      var vStream = parseTrackStream(videoChunks);
      var aStream = parseTrackStream(audioChunks);
      if (!vStream.moov || !aStream.moov || !vStream.fragments.length || !aStream.fragments.length) {
        return null;
      }
      var ftyp = vStream.ftyp || aStream.ftyp;
      if (!ftyp) return null;

      var vMoov = parseMoovChildren(vStream.moov);
      var aMoov = parseMoovChildren(aStream.moov);
      if (!vMoov.mvhd || !vMoov.traks.length || !aMoov.traks.length) {
        return null;
      }

      var mvhd = patchMvhdNextTrackId(vMoov.mvhd, 3);
      var vTrakInfo = patchTrakIdAndReadTimescale(vMoov.traks[0], 1);
      var aTrakInfo = patchTrakIdAndReadTimescale(aMoov.traks[0], 2);

      var mvexChildren = [];
      if (vMoov.mehd) mvexChildren.push(vMoov.mehd);
      mvexChildren.push(
        vMoov.trexes.length ? patchTrexTrackId(vMoov.trexes[0], 1) : makeDefaultTrex(1)
      );
      mvexChildren.push(
        aMoov.trexes.length ? patchTrexTrackId(aMoov.trexes[0], 2) : makeDefaultTrex(2)
      );
      var mergedMvex = wrapBox("mvex", mvexChildren);
      var mergedMoov = wrapBox(
        "moov",
        [mvhd, vTrakInfo.bytes, aTrakInfo.bytes, mergedMvex].concat(vMoov.others)
      );

      var allFrags = [];
      var hasAllTfdt = true;
      for (var i = 0; i < vStream.fragments.length; i++) {
        var vf = patchMoofAndGetTfdt(vStream.fragments[i].moof, 1);
        if (vf.tfdt === null) hasAllTfdt = false;
        allFrags.push({
          moof: vf.moof,
          mdat: vStream.fragments[i].mdat,
          timeSec: vf.tfdt !== null ? vf.tfdt / vTrakInfo.timescale : i,
          trackOrder: 0,
          idx: i
        });
      }
      for (var j = 0; j < aStream.fragments.length; j++) {
        var af = patchMoofAndGetTfdt(aStream.fragments[j].moof, 2);
        if (af.tfdt === null) hasAllTfdt = false;
        allFrags.push({
          moof: af.moof,
          mdat: aStream.fragments[j].mdat,
          timeSec: af.tfdt !== null ? af.tfdt / aTrakInfo.timescale : j,
          trackOrder: 1,
          idx: j
        });
      }

      if (hasAllTfdt) {
        allFrags.sort(function (a, b) {
          if (a.timeSec !== b.timeSec) return a.timeSec - b.timeSec;
          if (a.trackOrder !== b.trackOrder) return a.trackOrder - b.trackOrder;
          return a.idx - b.idx;
        });
      }

      var blobParts = [ftyp, mergedMoov];
      for (var k = 0; k < allFrags.length; k++) {
        patchMoofSeqNum(allFrags[k].moof, k + 1);
        blobParts.push(allFrags[k].moof);
        blobParts.push(allFrags[k].mdat);
      }

      return new Blob(blobParts, { type: "video/mp4" });
    } catch (e) {
      return null;
    }
  }

  // --- OPFS helpers (extension background origin) ----------------------------

  function getOpfsRoot() {
    if (
      typeof navigator === "undefined" ||
      !navigator.storage ||
      typeof navigator.storage.getDirectory !== "function"
    ) {
      return Promise.resolve(null);
    }
    return navigator.storage.getDirectory().catch(function () {
      return null;
    });
  }

  function createOpfsTempFile(prefix) {
    return getOpfsRoot().then(function (dir) {
      if (!dir) return null;
      var name = OPFS_PREFIX + (prefix || "vid") + "_" + Date.now() + "_" + ++opfsSeq + ".bin";
      return dir
        .getFileHandle(name, { create: true })
        .then(function (handle) {
          return handle.createWritable().then(function (writable) {
            return { name: name, handle: handle, writable: writable };
          });
        })
        .catch(function () {
          return null;
        });
    });
  }

  function opfsWrite(writable, data, position) {
    var payload = data instanceof Blob ? data : new Blob([data]);
    if (typeof position === "number" && typeof writable.seek === "function") {
      return writable.seek(position).then(function () {
        return writable.write(payload);
      });
    }
    return writable.write(payload);
  }

  function removeOpfsFile(name) {
    if (!name) return Promise.resolve();
    return getOpfsRoot().then(function (dir) {
      if (!dir) return;
      return dir.removeEntry(name).catch(function () {});
    });
  }

  function abortAndRemoveOpfsFile(temp) {
    if (!temp) return Promise.resolve();
    var p;
    try {
      p = temp.writable && typeof temp.writable.abort === "function"
        ? temp.writable.abort().catch(function () {})
        : Promise.resolve();
    } catch (e) {
      p = Promise.resolve();
    }
    return p.then(function () {
      return removeOpfsFile(temp.name);
    });
  }

  function cleanupStaleOpfsFiles() {
    return getOpfsRoot().then(function (dir) {
      if (!dir || typeof dir.entries !== "function") return;
      var now = Date.now();
      var iter = dir.entries();
      function next() {
        return iter.next().then(function (step) {
          if (step.done) return;
          var name = step.value[0];
          if (typeof name === "string" && name.indexOf(OPFS_PREFIX) === 0) {
            var m = name.match(/_(\d+)_\d+\.bin$/);
            var ts = m ? Number(m[1]) : 0;
            if (!ts || now - ts > 30 * 60 * 1000) {
              return dir.removeEntry(name).catch(function () {}).then(next);
            }
          }
          return next();
        });
      }
      return next().catch(function () {});
    });
  }

  function scanMp4FileBoxes(file) {
    var totalLen = file.size;
    var ftyp = null;
    var moov = null;
    var fragments = [];
    var pendingMoof = null;

    function step(pos) {
      if (pos + 8 > totalLen) {
        return Promise.resolve({ ftyp: ftyp, moov: moov, fragments: fragments });
      }
      var headEnd = Math.min(totalLen, pos + 16);
      return file
        .slice(pos, headEnd)
        .arrayBuffer()
        .then(function (ab) {
          var h = new Uint8Array(ab);
          if (h.length < 8) return { ftyp: ftyp, moov: moov, fragments: fragments };
          var size = readUint32(h, 0);
          var type = readBoxType(h, 4);
          var header = 8;
          if (size === 1) {
            if (h.length < 16) return { ftyp: ftyp, moov: moov, fragments: fragments };
            size = readUint32(h, 8) * 4294967296 + readUint32(h, 12);
            header = 16;
          } else if (size === 0) {
            size = totalLen - pos;
          }
          if (size < header || pos + size > totalLen) {
            return { ftyp: ftyp, moov: moov, fragments: fragments };
          }
          var nextPos = pos + size;
          if (type === "ftyp" && size <= 1024 * 1024) {
            return file
              .slice(pos, nextPos)
              .arrayBuffer()
              .then(function (b) {
                ftyp = new Uint8Array(b);
                return step(nextPos);
              });
          }
          if (type === "moov" && size <= 64 * 1024 * 1024) {
            return file
              .slice(pos, nextPos)
              .arrayBuffer()
              .then(function (b) {
                moov = new Uint8Array(b);
                return step(nextPos);
              });
          }
          if (type === "moof") {
            pendingMoof = { offset: pos, size: size };
            return step(nextPos);
          }
          if (type === "mdat" && pendingMoof) {
            fragments.push({
              moofOffset: pendingMoof.offset,
              moofSize: pendingMoof.size,
              mdatOffset: pos,
              mdatSize: size
            });
            pendingMoof = null;
            return step(nextPos);
          }
          return step(nextPos);
        });
    }

    return step(0);
  }

  function muxFmp4FilesToOpfs(videoFile, audioFile) {
    return Promise.all([scanMp4FileBoxes(videoFile), scanMp4FileBoxes(audioFile)])
      .then(function (scanned) {
        var vStream = scanned[0];
        var aStream = scanned[1];
        if (!vStream.moov || !aStream.moov || !vStream.fragments.length || !aStream.fragments.length) {
          return null;
        }
        var ftyp = vStream.ftyp || aStream.ftyp;
        if (!ftyp) return null;

        var vMoov = parseMoovChildren(vStream.moov);
        var aMoov = parseMoovChildren(aStream.moov);
        if (!vMoov.mvhd || !vMoov.traks.length || !aMoov.traks.length) {
          return null;
        }

        var mvhd = patchMvhdNextTrackId(vMoov.mvhd, 3);
        var vTrakInfo = patchTrakIdAndReadTimescale(vMoov.traks[0], 1);
        var aTrakInfo = patchTrakIdAndReadTimescale(aMoov.traks[0], 2);

        var mvexChildren = [];
        if (vMoov.mehd) mvexChildren.push(vMoov.mehd);
        mvexChildren.push(
          vMoov.trexes.length ? patchTrexTrackId(vMoov.trexes[0], 1) : makeDefaultTrex(1)
        );
        mvexChildren.push(
          aMoov.trexes.length ? patchTrexTrackId(aMoov.trexes[0], 2) : makeDefaultTrex(2)
        );
        var mergedMvex = wrapBox("mvex", mvexChildren);
        var mergedMoov = wrapBox(
          "moov",
          [mvhd, vTrakInfo.bytes, aTrakInfo.bytes, mergedMvex].concat(vMoov.others)
        );

        var allFrags = [];
        function indexTrack(file, frags, trackId, timescale, trackOrder) {
          var idx = 0;
          function next() {
            if (idx >= frags.length) return Promise.resolve();
            var f = frags[idx];
            var curIdx = idx++;
            return file
              .slice(f.moofOffset, f.moofOffset + f.moofSize)
              .arrayBuffer()
              .then(function (ab) {
                var moofBytes = new Uint8Array(ab);
                var tfdt = findTfdtInMoof(moofBytes, 8, moofBytes.length);
                allFrags.push({
                  file: file,
                  trackId: trackId,
                  moofOffset: f.moofOffset,
                  moofSize: f.moofSize,
                  mdatOffset: f.mdatOffset,
                  mdatSize: f.mdatSize,
                  tfdt: tfdt,
                  timeSec: tfdt !== null ? tfdt / timescale : curIdx,
                  trackOrder: trackOrder,
                  idx: curIdx
                });
                return next();
              });
          }
          return next();
        }

        return indexTrack(videoFile, vStream.fragments, 1, vTrakInfo.timescale, 0)
          .then(function () {
            return indexTrack(audioFile, aStream.fragments, 2, aTrakInfo.timescale, 1);
          })
          .then(function () {
            var hasAllTfdt = allFrags.every(function (f) {
              return f.tfdt !== null;
            });
            if (hasAllTfdt) {
              allFrags.sort(function (a, b) {
                if (a.timeSec !== b.timeSec) return a.timeSec - b.timeSec;
                if (a.trackOrder !== b.trackOrder) return a.trackOrder - b.trackOrder;
                return a.idx - b.idx;
              });
            }
            return createOpfsTempFile("muxed");
          })
          .then(function (out) {
            if (!out) return null;
            var chain = opfsWrite(out.writable, ftyp).then(function () {
              return opfsWrite(out.writable, mergedMoov);
            });

            var i = 0;
            function writeNextFrag() {
              if (i >= allFrags.length) return Promise.resolve();
              var frag = allFrags[i];
              var seqNum = ++i;
              return frag.file
                .slice(frag.moofOffset, frag.moofOffset + frag.moofSize)
                .arrayBuffer()
                .then(function (ab) {
                  var patched = patchMoofAndGetTfdt(new Uint8Array(ab), frag.trackId).moof;
                  patchMoofSeqNum(patched, seqNum);
                  return opfsWrite(out.writable, patched);
                })
                .then(function () {
                  return opfsWrite(
                    out.writable,
                    frag.file.slice(frag.mdatOffset, frag.mdatOffset + frag.mdatSize)
                  );
                })
                .then(writeNextFrag);
            }

            return chain
              .then(writeNextFrag)
              .then(function () {
                return out.writable.close();
              })
              .then(function () {
                return out.handle.getFile();
              })
              .then(function (file) {
                return { file: file, name: out.name };
              })
              .catch(function () {
                return abortAndRemoveOpfsFile(out).then(function () {
                  return null;
                });
              });
          });
      })
      .catch(function () {
        return null;
      });
  }

  root.VscMuxer = {
    muxFmp4Chunks: muxFmp4Chunks,
    muxFmp4FilesToOpfs: muxFmp4FilesToOpfs,
    opfs: {
      createTempFile: createOpfsTempFile,
      write: opfsWrite,
      removeFile: removeOpfsFile,
      abortAndRemove: abortAndRemoveOpfsFile,
      cleanupStale: cleanupStaleOpfsFiles
    }
  };
})(typeof globalThis !== "undefined" ? globalThis : self);
