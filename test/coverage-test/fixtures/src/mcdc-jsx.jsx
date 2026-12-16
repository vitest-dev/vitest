export function Panel({ isOpen, isAdmin }) {
  return (
    <div className={(isAdmin && !isOpen && 'wide') || undefined}>
      {isOpen && <Modal />}
      {isOpen && isAdmin && <span>admin</span>}
    </div>
  )
}

function Modal() {
  return <p>modal</p>
}
