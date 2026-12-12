// Общее состояние интерфейса. Функции заполняет app.js при запуске.
export const ui = {
  view: null, // { type: 'dm' | 'ch' | 'voice', id, gid? }
  server: null, // id сервера или null (личные сообщения)
  showMembers: localStorage.getItem('xabar-members') !== '0',
  render: () => {},
  openView: () => {},
  openServer: () => {},
  closeView: () => {},
  pushLayer: () => {},
  closeLayer: () => {},
  notify: () => {},
};

export const isMobile = () => matchMedia('(max-width: 820px)').matches;
export const isTouch = () => matchMedia('(pointer: coarse)').matches;
