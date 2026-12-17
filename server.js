
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(__dirname));

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

let ownerId = null;
let roomOpen = false;
let roomClosed = false;
let pinnedNotice = "";

const members = new Map();
const pending = new Map();
const history = [];

const MAX_HISTORY = 100;

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// 현재 참여자 목록
function getMembers() {
  return Array.from(members.entries()).map(([id, user]) => ({
    id,
    nickname: user.nickname,
    isOwner: user.isOwner
  }));
}

// 대기자 목록을 방장에게 전송
function updatePending() {
  if (!ownerId) return;

  io.to(ownerId).emit(
    "pending-update",
    Array.from(pending.entries()).map(([id, user]) => ({
      id,
      nickname: user.nickname
    }))
  );
}

// 참여자 목록 갱신
function updateMembers() {
  io.emit("members-update", getMembers());
}

io.on("connection", socket => {

  // 방장 로그인
  socket.on("host-login", password => {
    if (!ADMIN_PASSWORD) {
      return socket.emit(
        "join-error",
        "서버에 방장 암호가 설정되지 않았습니다."
      );
    }

    if (password !== ADMIN_PASSWORD) {
      return socket.emit(
        "join-error",
        "방장 암호가 올바르지 않습니다."
      );
    }

    if (ownerId && ownerId !== socket.id) {
      return socket.emit(
        "join-error",
        "이미 방장이 입장해 있습니다."
      );
    }

    if (roomClosed) {
      return socket.emit(
        "join-error",
        "이미 닫힌 방입니다. 서버를 재시작해 주세요."
      );
    }

    ownerId = socket.id;
    roomOpen = true;

    members.set(socket.id, {
      nickname: "방장",
      isOwner: true
    });

    socket.emit("host-success", {
      members: getMembers()
    });

    socket.emit("notice-update", pinnedNotice);
    updateMembers();
    updatePending();

    console.log("방장이 입장했습니다.");
  });

  // 일반 사용자 입장 요청
  socket.on("request-join", nickname => {
    if (typeof nickname !== "string") return;

    nickname = nickname.trim().slice(0, 15);

    if (!nickname) {
      return socket.emit("join-error", "닉네임을 입력해 주세요.");
    }

    if (!roomOpen || !ownerId || roomClosed) {
      return socket.emit(
        "join-error",
        "방장이 아직 입장하지 않았거나 방이 닫혔습니다."
      );
    }

    if (members.has(socket.id) || pending.has(socket.id)) return;

    if (
      Array.from(members.values()).some(
        user => user.nickname === nickname
      ) ||
      Array.from(pending.values()).some(
        user => user.nickname === nickname
      )
    ) {
      return socket.emit(
        "join-error",
        "이미 사용 중인 닉네임입니다."
      );
    }

    pending.set(socket.id, { nickname });

    socket.emit("join-pending");
    updatePending();
  });

  // 입장 승인
  socket.on("approve-join", targetId => {
    if (socket.id !== ownerId) return;
    if (typeof targetId !== "string") return;

    const user = pending.get(targetId);
    const target = io.sockets.sockets.get(targetId);

    if (!user || !target || roomClosed) return;

    pending.delete(targetId);

    members.set(targetId, {
      nickname: user.nickname,
      isOwner: false
    });

    target.emit("join-approved", {
      history,
      notice: pinnedNotice
    });

    updatePending();
    updateMembers();

    console.log(user.nickname + " 입장 승인");
  });

  // 입장 거절
  socket.on("reject-join", targetId => {
    if (socket.id !== ownerId) return;
    if (typeof targetId !== "string") return;

    const user = pending.get(targetId);
    if (!user) return;

    pending.delete(targetId);

    const target = io.sockets.sockets.get(targetId);
    if (target) {
      target.emit("join-rejected", "입장이 거절되었습니다.");
    }

    updatePending();
  });

  // 입장 요청 취소
  socket.on("cancel-request", () => {
    pending.delete(socket.id);
    updatePending();
  });

  // 메시지 전송
  socket.on("send-message", message => {
    const user = members.get(socket.id);

    if (!user || typeof message !== "string") return;

    message = message.trim().slice(0, 500);
    if (!message) return;

    const data = {
      nickname: user.nickname,
      message,
      isOwner: user.isOwner,
      time: Date.now()
    };

    history.push(data);

    if (history.length > MAX_HISTORY) {
      history.shift();
    }

    io.emit("new-message", data);
  });

  // 공지 고정
  socket.on("pin-notice", notice => {
    if (socket.id !== ownerId) return;
    if (typeof notice !== "string") return;

    pinnedNotice = notice.trim().slice(0, 200);

    io.emit("notice-update", pinnedNotice);
  });

  // 참여자 내보내기
  socket.on("kick-member", targetId => {
    if (socket.id !== ownerId) return;
    if (typeof targetId !== "string") return;
    if (targetId === ownerId) return;

    const user = members.get(targetId);
    if (!user || user.isOwner) return;

    const target = io.sockets.sockets.get(targetId);

    members.delete(targetId);

    if (target) {
      target.emit(
        "kicked",
        "방장에 의해 채팅방에서 내보내졌습니다."
      );
      target.disconnect(true);
    }

    updateMembers();
  });

  // 방 닫기
  socket.on("close-room", () => {
    if (socket.id !== ownerId) return;

    roomClosed = true;
    roomOpen = false;
    pending.clear();

    for (const [id, user] of members.entries()) {
      if (id === ownerId) continue;

      const target = io.sockets.sockets.get(id);

      if (target) {
        target.emit("room-closed", "방장이 채팅방을 닫았습니다.");
        target.disconnect(true);
      }

      members.delete(id);
    }

    updatePending();
    updateMembers();

    console.log("채팅방이 닫혔습니다.");
  });

  // 접속 종료
  socket.on("disconnect", () => {
    pending.delete(socket.id);

    if (socket.id === ownerId) {
      ownerId = null;
      roomOpen = false;

      for (const [id, user] of members.entries()) {
        if (!user.isOwner) {
          const target = io.sockets.sockets.get(id);

          if (target) {
            target.emit(
              "room-closed",
              "방장이 나가서 채팅방이 종료되었습니다."
            );
            target.disconnect(true);
          }

          members.delete(id);
        }
      }
    } else {
      members.delete(socket.id);
    }

    updatePending();
    updateMembers();
  });

});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`게임방 서버 실행 중: ${PORT}`);
});
