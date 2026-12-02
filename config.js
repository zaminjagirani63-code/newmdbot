const axios = require('axios');

module.exports = {
    BOT_NAME: process.env.BOT_NAME || "𓆩 PROXZAMIN MD BOT 𓆪",
    BOT_FANCY: "꧁༺ PROXZAMIN MD BOT v13 ༻꧂",
    OWNER_NUMBER: process.env.OWNER_NUMBER || "923702252191",
    CHANNEL_LINK: "https://whatsapp.com/channel/0029Vb68rilDeOMxcp2QUC26",
    CHANNEL_NAME: "MUJTBA TECH",
    CHANNEL_JID: "", // invite link se auto-resolve hota hai
    POSTIMG_PAGE: "https://postimg.cc/dVGHgr3b",
    DIRECT_IMAGE_URL: "https://i.postimg.cc/dVGHgr3b/logo.jpg",
    PREFIXES: [".", "/"],
    PORT: process.env.PORT || 3000,

    async getBotImageBuffer() {
        try {
            const imgUrl = this.DIRECT_IMAGE_URL;
            const imgRes = await axios.get(imgUrl, { responseType: 'arraybuffer', timeout: 5000 });
            return Buffer.from(imgRes.data, 'binary');
        } catch {
            return null;
        }
    }
};
